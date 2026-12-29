#nullable enable

using System.Threading.Channels;
using Revu.Core.Data.Repositories;
using Revu.Core.Models;
using Revu.Core.Services;

namespace Revu.Sidecar;

/// <summary>
/// Finds clips for the player's active objectives, one game at a time: on the player's click, or by itself once a
/// match's recording is saved. It waits while League is in champ select or a game, and stops reading
/// video the moment one starts. Suggestions are only stored; a clip file is cut when the player keeps one.
/// Once every clip of a game is kept or dropped, the game counts as reviewed.
/// </summary>
public sealed class AiClipWorker
{
    private const int ClipBeforeS = 15, ClipAfterS = 10, MinGameS = 300, MaxAttempts = 2, MaxNote = 2000;
    private static readonly TimeSpan ResumeWithin = TimeSpan.FromDays(2);
    private static readonly TimeSpan AccessCacheFor = TimeSpan.FromMinutes(10);

    private readonly AiClipStore _store;
    private readonly IAiClipClient _client;
    private readonly IAiClipFrameReader _frames;
    private readonly AiClipFinder _finder;
    private readonly IGameRepository _games;
    private readonly IVodRepository _vod;
    private readonly IObjectivesRepository _objectives;
    private readonly IEvidenceRepository _evidence;
    private readonly IReviewDraftRepository _drafts;
    private readonly IGameEventsRepository _events;
    private readonly IClipService _clips;
    private readonly IConfigService _config;
    private readonly Func<Task> _ensureBackedUp;
    private readonly Func<bool> _playing;
    private readonly SidecarEventHub _hub;
    private readonly SidecarBackgroundWork _work;
    private readonly ILogger<AiClipWorker> _logger;

    private readonly Channel<long> _queue = Channel.CreateUnbounded<long>(new UnboundedChannelOptions { SingleReader = true });
    private readonly SemaphoreSlim _keep = new(1, 1), _review = new(1, 1);
    private readonly object _gate = new();
    private (long GameId, CancellationTokenSource Stop, AiClipProgress Progress)? _running;
    private (string Token, AiClipAccess Access, DateTime Until)? _access;
    private int _started;

    public AiClipWorker(AiClipStore store, IAiClipClient client, IAiClipFrameReader frames, AiClipFinder finder,
        IGameRepository games, IVodRepository vod, IObjectivesRepository objectives, IEvidenceRepository evidence,
        IReviewDraftRepository drafts, IGameEventsRepository events, IClipService clips, IConfigService config,
        Func<Task> ensureBackedUp, Func<bool> playing, SidecarEventHub hub, SidecarBackgroundWork work, ILogger<AiClipWorker> logger)
    {
        _store = store;
        _client = client;
        _frames = frames;
        _finder = finder;
        _games = games;
        _vod = vod;
        _objectives = objectives;
        _evidence = evidence;
        _drafts = drafts;
        _events = events;
        _clips = clips;
        _config = config;
        _ensureBackedUp = ensureBackedUp;
        _playing = playing;
        _hub = hub;
        _work = work;
        _logger = logger;
    }

    /// <summary>A saved recording waits this long, so the match's own events are stored first.</summary>
    internal TimeSpan Settle { get; set; } = TimeSpan.FromSeconds(30);
    internal TimeSpan PollEvery { get; set; } = TimeSpan.FromSeconds(2);

    public sealed record Reply(bool Ok, string Error = "", long? BookmarkId = null);
    public sealed record Status(bool Allowed, bool On, string State, string Reason, bool Waiting, double Progress,
        string Step, int StepFromS, int StepToS, long ObjectiveId, string Objective, int More, IReadOnlyList<AiClipSuggestion> Clips);

    /// <summary>Start the dispatcher (idempotent) and pick up what the last run left. Only the non-isolated host calls this.</summary>
    public void Start()
    {
        if (Interlocked.Exchange(ref _started, 1) == 1) return;
        var recent = DateTimeOffset.UtcNow.Subtract(ResumeWithin).ToUnixTimeSeconds();
        foreach (var game in _store.Snapshot().Where(g => AiClipStatus.IsActive(g.Status)).OrderBy(g => g.UpdatedAt))
        {
            // A search the app closed on starts over once, never in a loop: every attempt costs money.
            if (game.UpdatedAt >= recent && game.Attempts < MaxAttempts) _queue.Writer.TryWrite(game.GameId);
            else Finish(game.GameId, AiClipStatus.Failed, "interrupted");
        }
        // Games the player went through before Revu marked them, or whose mark could not be saved.
        var through = _store.Snapshot().Where(g => g.MarkedReviewed is null && g.WentThrough()).Select(g => g.GameId).ToList();
        if (through.Count > 0) _work.TryRun("ai-clips-reviewed", async () =>
        {
            foreach (var gameId in through) await MarkReviewedAsync(gameId, decided: false, tell: false).ConfigureAwait(false);
            _hub.Publish("gameReviewed", new { gameId = 0L, reviewed = true }); // open pages read their games again once
        });
        _ = Task.Run(() => DispatchAsync(_work.Stopping));
    }

    /// <summary>What this account may do, and this game's search. An unreachable server reads as not allowed.</summary>
    public async Task<Status> GetStatusAsync(long gameId, CancellationToken ct)
    {
        var access = await AccessAsync(ct).ConfigureAwait(false);
        var game = gameId > 0 ? _store.Get(gameId) : null;
        var progress = new AiClipProgress(0, "");
        lock (_gate) if (_running is { } running && running.GameId == gameId) progress = running.Progress;
        var more = access.Allowed && game is not null && !AiClipStatus.IsActive(game.Status)
            ? (await ObjectivesAsync(gameId).ConfigureAwait(false)).Count(o => !game.Finished().Contains(o.Id)) : 0;
        return new Status(access.Allowed, access.On, game?.Status ?? "", game?.Reason ?? "",
            game is not null && AiClipStatus.IsActive(game.Status) && _playing(), progress.Share,
            progress.Step, progress.From, progress.To,
            game?.ObjectiveId ?? 0, game?.Objective ?? "", more, game?.Clips ?? []);
    }

    /// <summary>The player asked for clips. <paramref name="objectiveId"/> null = every active
    /// objective this game was not searched for yet, or all of them again when there is none left.</summary>
    public async Task<Reply> FindAsync(long gameId, long? objectiveId, CancellationToken ct)
    {
        if (!(await ClipShareLinks.SessionAsync(_config).ConfigureAwait(false)).SignedIn) return new(false, "needs_login");
        AiClipAccess access;
        // The player waits for this answer, and a server that gave none did not say no.
        try { access = await AskAccessAsync(ct).ConfigureAwait(false); }
        catch (AiClipException ex) { return new(false, CodeOf(ex.Kind)); }
        if (!access.Allowed) return new(false, "not_allowed");
        if (!access.On) return new(false, "unavailable");
        return await QueueAsync(gameId, objectiveId).ConfigureAwait(false);
    }

    /// <summary>A match's recording was just saved and linked. Never throws and never blocks the caller.</summary>
    public void OnRecordingSaved(long gameId)
    {
        if (Volatile.Read(ref _started) == 0 || !_config.AiClipsAutoEnabled) return;
        _work.TryRun("ai-clips-auto", async () =>
        {
            await Task.Delay(Settle, _work.Stopping).ConfigureAwait(false);
            if (!_config.AiClipsAutoEnabled || _store.Get(gameId) is not null) return;
            var access = await AccessAsync(_work.Stopping).ConfigureAwait(false);
            if (!access.Allowed || !access.On) return;
            var reply = await QueueAsync(gameId, null).ConfigureAwait(false);
            if (!reply.Ok) _logger.LogInformation("AI clips: game {GameId} not searched ({Reason})", gameId, reply.Error);
        });
    }

    public bool Cancel(long gameId)
    {
        var cancelled = false;
        _store.Update(gameId, g =>
        {
            if (g is null || !AiClipStatus.IsActive(g.Status)) return null;
            cancelled = true;
            return g with { Status = AiClipStatus.Cancelled, Reason = "" };
        });
        lock (_gate) if (_running is { } running && running.GameId == gameId) running.Stop.Cancel();
        if (cancelled) Publish(gameId);
        return cancelled;
    }

    /// <summary>Cut the clip and save it with the player's own words. Pressing it twice saves one clip.</summary>
    public async Task<Reply> KeepAsync(long gameId, string clipId, string note, CancellationToken ct)
    {
        await _keep.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var clip = _store.Get(gameId)?.Clips.FirstOrDefault(c => c.Id == clipId);
            if (clip is null) return new(false, "not_found");
            if (clip.State == AiClipState.Kept) return new(true, BookmarkId: clip.BookmarkId);
            var video = await SidecarEndpoints.ResolveLocalVodPathAsync(_vod, gameId).ConfigureAwait(false);
            if (video is null) return new(false, "no_recording");

            await _ensureBackedUp().ConfigureAwait(false);
            var champion = (await _games.GetAsync(gameId).ConfigureAwait(false))?.ChampionName ?? "";
            string? file;
            try { file = await _clips.ExtractClipAsync(video, clip.StartS, clip.EndS, champion, _config.ClipsFolder, ct).ConfigureAwait(false); }
            catch (ClipExtractionException ex)
            {
                _logger.LogWarning("AI clip for game {GameId} could not be saved: {Reason}", gameId, ex.Reason);
                return new(false, "save_failed");
            }
            if (string.IsNullOrEmpty(file)) return new(false, "save_failed");

            // The objective may have been deleted since the search; the clip is still worth keeping.
            var objective = await _objectives.GetAsync(clip.ObjectiveId).ConfigureAwait(false);
            var words = note.Trim();
            if (words.Length > MaxNote) words = words[..MaxNote];
            var bookmarkId = await ClipPersistence.PersistAsync(_vod, _objectives, _evidence, gameId, clip.StartS, clip.EndS, file,
                words.Length > 0 ? words : clip.Objective, "", objective?.Id,
                sourceKey: $"aiclip:{gameId}:{clip.Id}", reviewDrafts: _drafts).ConfigureAwait(false);
            _store.SetState(gameId, clipId, AiClipState.Kept, bookmarkId);
            await MarkReviewedAsync(gameId, decided: true).ConfigureAwait(false);
            return new(true, BookmarkId: bookmarkId);
        }
        finally { _keep.Release(); }
    }

    /// <summary>Drop a suggestion, or bring a dropped one back. A kept clip is deleted like any other clip.</summary>
    public async Task<Reply> DropAsync(long gameId, string clipId, bool dropped)
    {
        var clip = _store.Get(gameId)?.Clips.FirstOrDefault(c => c.Id == clipId);
        if (clip is null || clip.State == AiClipState.Kept) return new(false, "not_found");
        _store.SetState(gameId, clipId, dropped ? AiClipState.Dropped : AiClipState.New, null);
        await (dropped ? MarkReviewedAsync(gameId, decided: true) : UnmarkReviewedAsync(gameId)).ConfigureAwait(false);
        return new(true);
    }

    /// <summary>Marks the game reviewed once the player has been through all of its clips. Without a decision
    /// (<paramref name="decided"/> false: a search ended, or Revu started) only the first time, so a review the
    /// player deleted stays deleted. A player who requires notes to finish a review still has to write them.</summary>
    private Task MarkReviewedAsync(long gameId, bool decided, bool tell = true) => ReviewAsync(gameId, async game =>
    {
        if (!game.WentThrough() || (!decided && game.MarkedReviewed is not null)) return;
        if ((await _config.LoadAsync().ConfigureAwait(false)).RequireReviewNotes) return;
        await _ensureBackedUp().ConfigureAwait(false);
        var marked = await _games.MarkReviewedAsync(gameId).ConfigureAwait(false);
        _store.SetMarkedReviewed(gameId, marked || game.MarkedReviewed == true);
        if (marked && tell) _hub.Publish("gameReviewed", new { gameId, reviewed = true });
    });

    /// <summary>A dropped clip came back, so the game waits again, unless the player reviewed it themselves.</summary>
    private Task UnmarkReviewedAsync(long gameId) => ReviewAsync(gameId, async game =>
    {
        if (game.MarkedReviewed == true)
        {
            await _ensureBackedUp().ConfigureAwait(false);
            if (await _games.UnmarkReviewedAsync(gameId).ConfigureAwait(false)) _hub.Publish("gameReviewed", new { gameId, reviewed = false });
        }
        _store.SetMarkedReviewed(gameId, null);
    });

    /// <summary>One change at a time, on the record as it is then. The decision on the clip is saved already, so a
    /// failure here only leaves the game as it was; the next start tries a missing mark again.</summary>
    private async Task ReviewAsync(long gameId, Func<AiClipGame, Task> change)
    {
        await _review.WaitAsync().ConfigureAwait(false);
        try { if (_store.Get(gameId) is { } game) await change(game).ConfigureAwait(false); }
        catch (Exception ex) { _logger.LogWarning(ex, "AI clips: the review state of game {GameId} could not be saved", gameId); }
        finally { _review.Release(); }
    }

    /// <summary>What this account may do. An unreachable server reads as not allowed.</summary>
    private async Task<AiClipAccess> AccessAsync(CancellationToken ct)
    {
        try { return await AskAccessAsync(ct).ConfigureAwait(false); }
        catch (AiClipException ex)
        {
            _logger.LogDebug(ex, "AI clips: access could not be checked");
            return new(false, false);
        }
    }

    private async Task<AiClipAccess> AskAccessAsync(CancellationToken ct)
    {
        var (signedIn, token) = await ClipShareLinks.SessionAsync(_config).ConfigureAwait(false);
        if (!signedIn) return new(false, false);
        lock (_gate) if (_access is { } known && known.Token == token && known.Until > DateTime.UtcNow) return known.Access;
        var access = await _client.GetAccessAsync(token, ct).ConfigureAwait(false);
        lock (_gate) _access = (token, access, DateTime.UtcNow + AccessCacheFor);
        return access;
    }

    /// <summary>The code the UI words.</summary>
    private static string CodeOf(AiClipErrorKind kind) => kind switch
    {
        AiClipErrorKind.NeedsLogin => "needs_login",
        AiClipErrorKind.NotAllowed => "not_allowed",
        AiClipErrorKind.Quota => "quota",
        AiClipErrorKind.Busy => "busy",
        AiClipErrorKind.Unavailable => "unavailable",
        _ => "failed",
    };

    private async Task<Reply> QueueAsync(long gameId, long? objectiveId)
    {
        var game = await _games.GetAsync(gameId).ConfigureAwait(false);
        if (game is null) return new(false, "not_found");
        if (await SidecarEndpoints.ResolveLocalVodPathAsync(_vod, gameId).ConfigureAwait(false) is null) return new(false, "no_recording");
        var objectives = objectiveId is > 0
            ? await _objectives.GetAsync(objectiveId.Value).ConfigureAwait(false) is { } one ? [one] : []
            : await ObjectivesAsync(gameId).ConfigureAwait(false);
        if (objectives.Count == 0) return new(false, "no_objective");

        var queued = false;
        _store.Update(gameId, g =>
        {
            if (g is not null && AiClipStatus.IsActive(g.Status)) return null;
            queued = true;
            var searched = g?.Finished() ?? [];
            var todo = objectives.Where(o => !searched.Contains(o.Id)).ToList();
            if (todo.Count == 0) todo = [.. objectives];
            return new AiClipGame(gameId, todo[0].Id, todo[0].Title, AiClipStatus.Queued, "", 0, 0, g?.Clips ?? [],
                [.. todo.Select(o => o.Id)], searched, MarkedReviewed: g?.MarkedReviewed);
        });
        if (queued)
        {
            _queue.Writer.TryWrite(gameId);
            Publish(gameId);
        }
        return new(true);
    }

    /// <summary>Every active objective that applies to this game's champion, the main one first. The phase it is
    /// practiced in does not matter: "Review mid game fights" is post-game work about what happened in the game.
    /// The plan step turns down an objective that no recording can show.</summary>
    private async Task<IReadOnlyList<ObjectiveSummary>> ObjectivesAsync(long gameId)
    {
        if (await _games.GetAsync(gameId).ConfigureAwait(false) is not { } game) return [];
        var active = await _objectives.GetActiveForChampionAsync(game.ChampionName).ConfigureAwait(false);
        return [.. active.OrderByDescending(o => o.IsPriority)];
    }

    private async Task DispatchAsync(CancellationToken stopping)
    {
        try
        {
            await foreach (var gameId in _queue.Reader.ReadAllAsync(stopping).ConfigureAwait(false))
            {
                var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                if (!_work.TryRun("ai-clips", async () =>
                    {
                        try { await RunAsync(gameId, stopping).ConfigureAwait(false); }
                        finally { done.TrySetResult(); }
                    })) return;
                await done.Task.ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (stopping.IsCancellationRequested) { }
    }

    private async Task RunAsync(long gameId, CancellationToken stopping)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        lock (_gate) _running = (gameId, stop, new AiClipProgress(0, ""));
        try
        {
            if (_store.Get(gameId)?.Status != AiClipStatus.Queued && _store.Get(gameId)?.Status != AiClipStatus.Running) return;
            await QuietAsync(stop.Token).ConfigureAwait(false);
            var todo = _store.Get(gameId)?.Remaining() ?? [];
            var results = new List<AiClipSearchResult>();
            var missed = new List<long>();
            AiClipException? unanswered = null;
            for (var i = 0; i < todo.Count; i++)
            {
                var id = todo[i];
                var title = (await _objectives.GetAsync(id).ConfigureAwait(false))?.Title;
                var run = _store.Update(gameId, g => g is null || !AiClipStatus.IsActive(g.Status) ? null
                    : g with { Status = AiClipStatus.Running, Reason = "", Attempts = g.Attempts + 1, ObjectiveId = id, Objective = title ?? g.Objective });
                if (run is null || run.Status != AiClipStatus.Running) return;
                Publish(gameId);

                AiClipSearchResult? result = null;
                // An objective deleted since, or one the AI gave no usable answer for, never costs the others.
                if (title is not null)
                {
                    try { result = await SearchAsync(run, i, todo.Count, stop.Token).ConfigureAwait(false); }
                    catch (AiClipException ex) when (ex.Kind == AiClipErrorKind.NoAnswer) { unanswered = ex; missed.Add(id); }
                    if (_store.Get(gameId)?.Status != AiClipStatus.Running) return;
                }
                if (result is not null) results.Add(result);
                // Each objective's clips show as soon as it is done. A restart goes on with the next one, and then
                // asks once more for those without an answer.
                _store.Update(gameId, g => g is null || g.Status != AiClipStatus.Running ? null : g with
                {
                    Attempts = 0,
                    Todo = [.. todo.Skip(i + 1), .. missed],
                    Searched = result is null ? g.Finished() : [.. g.Finished().Append(id).Distinct()],
                    // This search's answer replaces what it left undecided last time.
                    Clips = result is null ? g.Clips : [.. g.Clips.Where(c => c.State != AiClipState.New || c.ObjectiveId != id)
                        .Concat(result.Moments.Select(m => Suggest(run, m))).OrderBy(c => c.AtS)],
                });
                if (result is not null) _logger.LogInformation("AI clips: {Count} found for game {GameId}, objective {ObjectiveId}", result.Moments.Count, gameId, id);
            }
            // The clips found stay, and the next search only covers what is left.
            if (unanswered is not null) throw unanswered;
            Finish(gameId, results.Count == 0 ? AiClipStatus.Failed : AiClipStatus.Done,
                results.Count == 0 ? "no_objective"
                : results.Any(r => r.Moments.Count > 0) ? ""
                : results.All(r => r.Outcome == AiClipOutcome.TooShort) ? "too_short"
                : results.All(r => r.Outcome == AiClipOutcome.NotVisible) ? "not_visible" : "none");
        }
        // Closing the app leaves the record as it is, so the next start picks it up.
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (AiClipException ex)
        {
            _logger.LogWarning("AI clips: game {GameId} stopped ({Kind}: {Message})", gameId, ex.Kind, ex.Message);
            Finish(gameId, AiClipStatus.Failed, CodeOf(ex.Kind));
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "AI clips: game {GameId} failed", gameId);
            Finish(gameId, AiClipStatus.Failed, ex is IOException or InvalidDataException ? "video" : "failed");
        }
        finally
        {
            lock (_gate) _running = null;
            // The player may have decided on every clip while the search was still looking for more.
            await MarkReviewedAsync(gameId, decided: false).ConfigureAwait(false);
        }
    }

    private async Task<AiClipSearchResult?> SearchAsync(AiClipGame run, int index, int count, CancellationToken ct)
    {
        var game = await _games.GetAsync(run.GameId).ConfigureAwait(false);
        var objective = await _objectives.GetAsync(run.ObjectiveId).ConfigureAwait(false);
        var video = await SidecarEndpoints.ResolveLocalVodPathAsync(_vod, run.GameId).ConfigureAwait(false);
        var reason = video is null ? "no_recording" : game is null || objective is null ? "no_objective" : null;
        if (reason is not null)
        {
            Finish(run.GameId, AiClipStatus.Failed, reason);
            return null;
        }
        if (game!.GameDuration < MinGameS) return new(AiClipOutcome.TooShort, []);
        var (signedIn, token) = await ClipShareLinks.SessionAsync(_config).ConfigureAwait(false);
        if (!signedIn) throw new AiClipException(AiClipErrorKind.NeedsLogin, "Not signed in.");

        var events = (await _events.GetEligibleEventsAsync(run.GameId).ConfigureAwait(false))
            .Where(e => e.EventType is GameEvent.EventTypes.Kill or GameEvent.EventTypes.Death or GameEvent.EventTypes.Assist)
            .Select(e => new AiClipEvent(e.GameTimeS, e.EventType.ToLowerInvariant())).ToList();
        var details = string.Join("\n", new[] { objective!.Description, objective.CompletionCriteria }.Where(s => !string.IsNullOrWhiteSpace(s)));
        var decided = run.Clips.Where(c => c.ObjectiveId == run.ObjectiveId && c.State != AiClipState.New).Select(c => (double)c.AtS).ToList();
        var search = new AiClipSearch(video!, objective.Title, details, game.ChampionName, game.Position, game.GameDuration, events, decided);
        return await _finder.FindAsync(search, token, (start, end, every, width, height, stop) =>
            ReadWhenQuietAsync(video!, start, end, every, width, height, stop), new ProgressSink(p => Report(run.GameId, p with { Share = (index + p.Share) / count })), ct).ConfigureAwait(false);
    }

    /// <summary>The game always wins: video is read only outside champ select and matches, and a read that is
    /// under way when one starts is stopped and done again afterwards.</summary>
    private async Task<IReadOnlyList<AiClipFrame>> ReadWhenQuietAsync(string video, double start, double end, int every,
        int width, int height, CancellationToken ct)
    {
        while (true)
        {
            await QuietAsync(ct).ConfigureAwait(false);
            using var read = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var reading = _frames.ReadAsync(video, start, end, every, width, height, read.Token);
            while (await Task.WhenAny(reading, Task.Delay(PollEvery, ct)).ConfigureAwait(false) != reading)
                if (_playing() || ct.IsCancellationRequested) { read.Cancel(); break; }
            try
            {
                var frames = await reading.ConfigureAwait(false);
                await QuietAsync(ct).ConfigureAwait(false); // the upload that follows would share the player's line
                return frames;
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { /* a match started */ }
        }
    }

    private async Task QuietAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        while (_playing()) await Task.Delay(PollEvery, ct).ConfigureAwait(false);
    }

    private static AiClipSuggestion Suggest(AiClipGame run, AiClipMoment moment)
    {
        var at = (int)Math.Round(moment.At);
        return new(Guid.NewGuid().ToString("N"), run.ObjectiveId, run.Objective, at, Math.Max(0, at - ClipBeforeS), at + ClipAfterS, moment.Confidence);
    }

    private void Report(long gameId, AiClipProgress progress)
    {
        lock (_gate)
        {
            if (_running is not { } running || running.GameId != gameId) return;
            _running = running with { Progress = progress };
        }
        Publish(gameId);
    }

    private void Finish(long gameId, string status, string reason)
    {
        _store.Update(gameId, g => g is null || !AiClipStatus.IsActive(g.Status) ? null : g with { Status = status, Reason = reason });
        Publish(gameId);
    }

    /// <summary>The page re-reads the status; the event only says when.</summary>
    private void Publish(long gameId) => _hub.Publish("aiClipsProgress", new { gameId });

    private sealed class ProgressSink(Action<AiClipProgress> report) : IProgress<AiClipProgress>
    {
        public void Report(AiClipProgress value) => report(value);
    }
}
