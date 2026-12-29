#nullable enable

using Revu.Core.Constants;
using Revu.Core.Data.Repositories;
using Revu.Core.Models;
using Revu.Core.Services;

namespace Revu.Sidecar;

/// <summary>
/// Collects the AI clips of the last session across its games and learning objectives, for the player to go
/// through in one sitting: one objective at a time, the main one first, and the oldest game first within it.
///
/// <para>A session here is the last run of games without a long break, not the row Start session writes:
/// that row covers one calendar day, and players also queue without it or play past midnight. Older games
/// follow for a few days, while they have clips to look at or a search that stopped, and for a while after
/// their last clip was decided, so the player can go back to it in the same sitting. After that a game's
/// clips are only on its own recording page.</para>
///
/// <para>Reads the clip file, the database and the recordings folder, never the network, so clips that were
/// already found stay reachable offline. Any failure is an empty reply with ErrorText set.</para>
/// </summary>
public sealed class AiClipSessionReader(
    AiClipStore store,
    IGameHistoryQuery history,
    IVodRepository vods,
    IObjectivesRepository objectives,
    ISessionLogRepository sessions,
    IConfigService config,
    LcuLiveState live,
    ILogger<AiClipSessionReader> logger,
    TimeProvider? time = null)
{
    public const string FailedText = "Couldn't load your AI clips.";
    /// <summary>Two games belong to one session when the second starts this soon after the first ends. A sitting
    /// with the clips of older games lasts as long.</summary>
    internal static readonly TimeSpan Break = TimeSpan.FromHours(3);
    /// <summary>Between two games of a session the client stays open and the break is shorter than this.</summary>
    internal static readonly TimeSpan Pause = TimeSpan.FromMinutes(30);
    /// <summary>A client that has been away this long is closed. A single failed check also reads as closed, and so
    /// does a start of Revu until its first check.</summary>
    internal static readonly TimeSpan Gone = TimeSpan.FromMinutes(1);
    /// <summary>How long a game's clips are offered here, the days Home offers a game for review.</summary>
    internal static readonly TimeSpan OfferFor = TimeSpan.FromDays(3);
    /// <summary>A game's search starts by itself once its recording is saved, well within this time after the game.</summary>
    internal static readonly TimeSpan SoonFor = TimeSpan.FromMinutes(10);
    /// <summary>The worker looks at a recording once, half a minute after it was saved. After this it has.</summary>
    internal static readonly TimeSpan LookedAtWithin = TimeSpan.FromMinutes(2);
    // More than anyone plays in that time.
    private const int MaxGames = 60;

    private readonly TimeProvider _time = time ?? TimeProvider.System;

    public async Task<AiClipSessionDto> ReadAsync(CancellationToken ct = default)
    {
        try
        {
            var now = _time.GetUtcNow();
            var offered = now.Subtract(OfferFor).ToUnixTimeSeconds();
            var sitting = now.Subtract(Break).ToUnixTimeSeconds();
            // Hidden games never come back from this query. A remake, or a game typed in by hand, has no clips.
            var games = (await history.GetRecentAsync(limit: MaxGames))
                .Where(g => !g.IsRemake && GameConstants.RankedQueueTypes.Contains(g.QueueType ?? "")).ToList();
            var searches = store.Snapshot().DistinctBy(s => s.GameId).ToDictionary(s => s.GameId);
            // Only an account that has been searched for before gets a search by itself, as far as can be told offline.
            // A sign-in can run out unnoticed, but a player without one signed out.
            var startsAlone = config.AiClipsAutoEnabled && searches.Count > 0 && config.RiotSessionToken.Length > 0;
            var lastEnded = games.Count > 0 ? EndOf(games[0]) : 0;
            var session = lastEnded < offered ? [] : games.Take(SessionLength(games)).Select(g => g.GameId).ToHashSet();
            var listed = games.Where(g => session.Contains(g.GameId)
                || EndOf(g) >= offered && searches.TryGetValue(g.GameId, out var found)
                    && (found.UpdatedAt >= sitting || found.Status == AiClipStatus.Failed || found.Clips.Any(c => c.State == AiClipState.New))).ToList();
            var paths = await vods.GetVodPathsAsync([.. listed.Select(g => g.GameId)]);
            // Current titles and their order. A finished or deleted objective keeps the title it was searched with.
            var active = (await objectives.GetActiveAsync()).Select((o, rank) => (o.Id, o.Title, Rank: rank)).ToDictionary(o => o.Id);
            ct.ThrowIfCancellationRequested();

            var gameDtos = new List<AiClipSessionGameDto>();
            var clips = new List<(int Rank, AiClipSessionClipDto Clip)>();
            foreach (var game in listed)
            {
                var search = searches.GetValueOrDefault(game.GameId);
                var recording = Playable(game.GameId, paths.GetValueOrDefault(game.GameId));
                var (before, lost) = (clips.Count, 0);
                foreach (var clip in search?.Clips ?? [])
                {
                    var waiting = clip.State == AiClipState.New;
                    if (waiting && (recording is not { } video || clip.EndS <= video.Start)) { lost++; continue; }
                    if (!waiting && !session.Contains(game.GameId) && search!.UpdatedAt < sitting) continue;
                    var known = active.TryGetValue(clip.ObjectiveId, out var objective);
                    clips.Add((known ? objective.Rank : int.MaxValue, new(clip.Id, game.GameId, clip.ObjectiveId,
                        known ? objective.Title : clip.Objective, clip.AtS, clip.StartS, clip.EndS, clip.State)));
                }
                var state = await StateAsync(game, search, session.Contains(game.GameId), recording is not null, startsAlone, now);
                if (!session.Contains(game.GameId) && clips.Count == before && state == AiClipStatus.Done) continue;
                gameDtos.Add(new(game.GameId, game.ChampionName, game.EnemyLaner, game.Win,
                    DateTimeOffset.FromUnixTimeSeconds(game.Timestamp).LocalDateTime.ToString("MMM dd, HH:mm"), EndOf(game),
                    session.Contains(game.GameId), recording?.Path, recording?.Start ?? 0, lost, state, ReasonNow(search, state, now)));
            }

            // The session's clips, then the older ones. Games arrive newest first, so a later index is an older game.
            var age = gameDtos.Select((g, i) => (g.GameId, Index: i)).ToDictionary(g => g.GameId, g => g.Index);
            var ordered = clips.OrderByDescending(c => session.Contains(c.Clip.GameId)).ThenBy(c => c.Rank)
                .ThenBy(c => c.Clip.Objective, StringComparer.OrdinalIgnoreCase).ThenBy(c => c.Clip.ObjectiveId)
                .ThenByDescending(c => age[c.Clip.GameId]).ThenBy(c => c.Clip.AtS).Select(c => c.Clip).ToList();
            var playing = live.IsGameInProgress || live.IsInChampSelect;
            return new(gameDtos, ordered, playing, !playing && session.Count > 0 && await IsOverAsync(lastEnded, now));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "AI clips: the last session could not be read");
            return new([], [], false, false, FailedText);
        }
    }

    /// <summary>Whether the player has stopped playing. Many queue without Start session or leave without Finish
    /// session, so a closed client or a longer pause says it as well.</summary>
    private async Task<bool> IsOverAsync(long lastEnded, DateTimeOffset now)
    {
        if (!live.IsLcuConnected && now - live.LcuChangedAt >= Gone) return true;
        if (now.ToUnixTimeSeconds() - lastEnded >= (long)Pause.TotalSeconds) return true;
        // A session that ran past midnight is the row of the day before.
        foreach (var day in new[] { now.LocalDateTime, now.LocalDateTime.AddDays(-1) })
        {
            if ((await sessions.GetSessionAsync(day.ToString("yyyy-MM-dd")))?.EndedAt >= lastEnded) return true;
        }
        return false;
    }

    private static long EndOf(GameStats game) => game.Timestamp + game.GameDuration;

    /// <summary>How far the game's search is. Without one, whether it still starts by itself, should have, or is up to
    /// the player. A game with no objective left to look for counts as done: that is the worker's own rule, and asking
    /// it for such a game would search every objective a second time. A finished search of a game of this
    /// session that left out an objective the player already had back then counts as missed. An older game stays done:
    /// reopening days of games at once would use up the daily limit, and each one's own page offers what is left.</summary>
    private async Task<string> StateAsync(GameStats game, AiClipGame? search, bool inSession, bool recorded, bool startsAlone, DateTimeOffset now)
    {
        if (search is not null && AiClipStatus.IsActive(search.Status)) return search.Status;
        var left = (await objectives.GetActiveForChampionAsync(game.ChampionName))
            .Where(o => search?.Finished().Contains(o.Id) != true).ToList();
        if (left.Count == 0) return AiClipStatus.Done;
        if (search?.Status == AiClipStatus.Done)
            return inSession && startsAlone && recorded && left.Any(o => (o.CreatedAt ?? 0) <= EndOf(game)) ? AiClipSessionGameDto.Missed : AiClipStatus.Done;
        if (search is not null) return search.Status;
        if (!startsAlone) return "";
        if (now.ToUnixTimeSeconds() - EndOf(game) >= (long)SoonFor.TotalSeconds) return recorded ? AiClipSessionGameDto.Missed : "";
        // A recording the worker turned down, because the sign-in had run out or the server did not answer, stays that way.
        var starts = !recorded || config.HasValidRiotSession && (await vods.GetVodAsync(game.GameId))?.MatchedAt is { } saved
            && now.ToUnixTimeSeconds() - saved < (long)LookedAtWithin.TotalSeconds;
        return starts ? AiClipSessionGameDto.Soon : AiClipSessionGameDto.Missed;
    }

    /// <summary>Why the search stopped or never started, as long as that still holds. The daily limit starts over at
    /// midnight UTC, a server that was busy or switched off a while ago may well answer now, and the player may have
    /// signed in again.</summary>
    private string ReasonNow(AiClipGame? search, string state, DateTimeOffset now)
    {
        var signedIn = config.HasValidRiotSession;
        if (state == AiClipSessionGameDto.Missed) return signedIn ? "" : "needs_login";
        if (search is null) return "";
        var since = search.Reason switch
        {
            "quota" => new DateTimeOffset(now.UtcDateTime.Date, TimeSpan.Zero),
            "busy" or "unavailable" => now - SoonFor,
            "needs_login" when signedIn => now - SoonFor,
            _ => DateTimeOffset.MinValue,
        };
        return search.StatusAt < since.ToUnixTimeSeconds() ? "" : search.Reason;
    }

    /// <summary>How many of these games, newest first, make up the last session.</summary>
    internal static int SessionLength(IReadOnlyList<GameStats> newestFirst)
    {
        var length = Math.Min(1, newestFirst.Count);
        while (length < newestFirst.Count)
        {
            var older = newestFirst[length];
            var gap = newestFirst[length - 1].Timestamp - EndOf(older);
            if (gap > (long)Break.TotalSeconds) break;
            length++;
        }
        return length;
    }

    /// <summary>The recording linked to the game, when it is on this computer and its timing can be read.
    /// Same rule as <see cref="SidecarEndpoints.ResolveLocalVodPathAsync"/>, without a query per game.</summary>
    private static (string Path, double Start)? Playable(long gameId, string? stored)
    {
        if (!LocalPathPolicy.TryGetLocalFullPath(stored, out var full) || !File.Exists(full)) return null;
        try { return (full, RecordingTimeline.ReadGameTimeAtVideoStart(full, gameId)); }
        catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException) { return null; }
    }
}
