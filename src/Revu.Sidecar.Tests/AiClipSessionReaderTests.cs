using Microsoft.Extensions.Logging.Abstractions;
using Revu.Core.Data.Repositories;
using Revu.Core.Services;
using Xunit;

namespace Revu.Sidecar.Tests;

/// <summary>
/// GET /api/ai-clips/session: the clips of the last run of games, for all learning objectives, in the order
/// the player goes through them, and what each game's search is doing.
/// </summary>
public sealed class AiClipSessionReaderTests : IAsyncLifetime
{
    private sealed class FixedClock(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private static readonly DateTimeOffset Now = new(2026, 3, 10, 2, 0, 0, TimeSpan.Zero);
    private const int Length = 1800;

    private readonly SidecarWriteScope _scope = new();
    private readonly string _root = Path.Combine(Path.GetTempPath(), "Revu.Sidecar.Tests", "ai-clip-session-" + Guid.NewGuid().ToString("N"));
    private readonly LcuLiveState _live = new();
    private readonly AiClipStore _store;
    private DateTimeOffset _storedAt = Now.AddDays(-1);
    private int _clipCount;

    public AiClipSessionReaderTests()
    {
        Directory.CreateDirectory(_root);
        _store = new AiClipStore(Path.Combine(_root, "ai-clips.json"), NullLogger<AiClipStore>.Instance, () => _storedAt.ToUnixTimeSeconds());
    }

    public Task InitializeAsync() => _scope.InitializeAsync();

    public Task DisposeAsync()
    {
        _scope.Dispose();
        try { Directory.Delete(_root, recursive: true); } catch (IOException) { }
        return Task.CompletedTask;
    }

    private AiClipSessionReader Reader() => new(_store, _scope.Games, _scope.Vod, _scope.Objectives, _scope.SessionLog, _scope.Config, _live,
        NullLogger<AiClipSessionReader>.Instance, new FixedClock(Now));

    /// <summary>A game that ended this long before now, with a recording on disk unless told otherwise.</summary>
    private async Task SeedAsync(long gameId, double endedHoursAgo, bool recording = true, bool win = true)
    {
        var ended = Now.AddHours(-endedHoursAgo).ToUnixTimeSeconds();
        await _scope.SeedGameAsync(gameId, win: win, timestamp: ended - Length, durationSeconds: Length);
        if (recording) await RecordAsync(gameId);
    }

    private async Task RecordAsync(long gameId)
    {
        var path = VideoPath(gameId);
        await File.WriteAllTextAsync(path, "not really a video");
        await _scope.Vod.LinkVodAsync(gameId, path, fileSize: 10, durationSeconds: Length);
    }

    /// <summary>When the recording was saved, by the clock of these tests. Linking it writes the real time.</summary>
    private async Task SavedAsync(long gameId, int minutesAgo)
    {
        using var conn = _scope.ConnectionFactory.CreateConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "UPDATE vod_files SET matched_at = @at WHERE game_id = @game";
        cmd.Parameters.AddWithValue("@at", Now.AddMinutes(-minutesAgo).ToUnixTimeSeconds());
        cmd.Parameters.AddWithValue("@game", gameId);
        Assert.Equal(1, await cmd.ExecuteNonQueryAsync());
    }

    private string VideoPath(long gameId) => Path.Combine(_root, $"{gameId}.mp4");

    private AiClipSuggestion Clip(long objectiveId, int at, string state = AiClipState.New, string objective = "As searched") =>
        new($"clip-{++_clipCount}", objectiveId, objective, at, at - 15, at + 10, 80, state);

    private void Found(long gameId, params AiClipSuggestion[] clips) => Search(gameId, AiClipStatus.Done, "", clips);

    private void Search(long gameId, string status, string reason, params AiClipSuggestion[] clips) =>
        _store.Update(gameId, _ => new AiClipGame(gameId, clips.FirstOrDefault()?.ObjectiveId ?? 0, "", status, reason, 1, 0, clips));

    private void SignIn(bool valid = true)
    {
        _scope.Config.Current.RiotSessionToken = "session";
        _scope.Config.Current.RiotSessionExpiresAt = DateTimeOffset.UtcNow.AddDays(valid ? 1 : -1).ToUnixTimeSeconds();
    }

    private Task<long> ObjectiveAsync(string title) => _scope.Objectives.CreateWithPhasesAsync(title, "", "primary", "", "",
        practicePre: false, practiceIn: true, practicePost: false);

    [Fact]
    public async Task ClipsOfEveryGameAndObjective_ComeOneObjectiveAtATime_TheMainOneFirst_OldestGameFirst()
    {
        var waves = await ObjectiveAsync("Crash the wave");
        var jungler = await ObjectiveAsync("Track the jungler");
        await _scope.Objectives.SetPriorityAsync(jungler);
        await SeedAsync(1, endedHoursAgo: 2.5);
        await SeedAsync(2, endedHoursAgo: 1.5);
        await SeedAsync(3, endedHoursAgo: 0.1);
        Found(1, Clip(waves, 300), Clip(jungler, 900), Clip(jungler, 400));
        Found(3, Clip(jungler, 200));
        Found(2, Clip(waves, 100));

        var session = await Reader().ReadAsync();

        Assert.Equal("", session.ErrorText);
        Assert.Equal([3, 2, 1], session.Games.Select(g => g.GameId));
        Assert.All(session.Games, g => Assert.True(g.InSession));
        // Home's and the page's "Yesterday" read this format (relativeDay in journal-takeaway.mjs).
        Assert.Equal(Now.AddHours(-0.1).AddSeconds(-Length).ToLocalTime().ToString("MMM dd, HH:mm"), session.Games[0].DatePlayed);
        Assert.Equal(Now.AddHours(-0.1).ToUnixTimeSeconds(), session.Games[0].EndedAt);
        Assert.Equal([("Track the jungler", 1, 400), ("Track the jungler", 1, 900), ("Track the jungler", 3, 200),
            ("Crash the wave", 1, 300), ("Crash the wave", 2, 100)],
            session.Clips.Select(c => (c.Objective, c.GameId, c.AtS)));
    }

    [Fact]
    public async Task ALongBreakEndsTheSession_AndMidnightDoesNot()
    {
        // It is 02:00 now, so these games ran on both sides of midnight.
        await SeedAsync(10, endedHoursAgo: 9);
        await SeedAsync(11, endedHoursAgo: 5);
        await SeedAsync(12, endedHoursAgo: 2);
        await SeedAsync(13, endedHoursAgo: 0.5);

        var session = await Reader().ReadAsync();

        // 11 ended 2.5 hours before 12 began. 10 ended 3.5 hours before 11 began.
        Assert.Equal([13, 12, 11], session.Games.Select(g => g.GameId));
    }

    [Fact]
    public async Task OlderGames_FollowTheSession_OnlyWhileTheyHaveClipsToLookAt()
    {
        var main = await ObjectiveAsync("Main");
        var second = await ObjectiveAsync("Second");
        await _scope.Objectives.SetPriorityAsync(main);
        await SeedAsync(20, endedHoursAgo: 73);
        await SeedAsync(21, endedHoursAgo: 50);
        await SeedAsync(22, endedHoursAgo: 30);
        await SeedAsync(23, endedHoursAgo: 1);
        Found(20, Clip(main, 100));
        Found(21, Clip(main, 100), Clip(main, 200, AiClipState.Kept));
        Found(22, Clip(main, 100, AiClipState.Dropped));
        Found(23, Clip(second, 100), Clip(second, 200, AiClipState.Kept));

        var session = await Reader().ReadAsync();

        // The session leads even though the older clip is for the main objective. Three days is the limit.
        Assert.Equal([(23, 100, AiClipState.New), (23, 200, AiClipState.Kept), (21, 100, AiClipState.New)],
            session.Clips.Select(c => (c.GameId, c.AtS, c.State)));
        Assert.Equal([(23, true), (21, false)], session.Games.Select(g => (g.GameId, g.InSession)));
    }

    [Fact]
    public async Task AnOlderGame_StaysForAWhileAfterItsLastClipWasDecided()
    {
        await SeedAsync(25, endedHoursAgo: 30);
        await SeedAsync(26, endedHoursAgo: 1);
        var last = Clip(1, 100);
        Found(25, last);

        _storedAt = Now.AddMinutes(-10);
        _store.SetState(25, last.Id, AiClipState.Dropped, null);
        var justDecided = await Reader().ReadAsync();
        _storedAt = Now.AddHours(-4);
        _store.SetState(25, last.Id, AiClipState.Dropped, null);
        var later = await Reader().ReadAsync();

        Assert.Equal([(25, AiClipState.Dropped)], justDecided.Clips.Select(c => (c.GameId, c.State)));
        Assert.Equal(VideoPath(25), justDecided.Games.Single(g => g.GameId == 25).VodPath);
        Assert.Empty(later.Clips);
        Assert.Equal([26], later.Games.Select(g => g.GameId));
    }

    [Fact]
    public async Task AWaitingClip_NeedsARecordingThatCanPlayIt()
    {
        await SeedAsync(30, endedHoursAgo: 3, recording: false);
        await SeedAsync(31, endedHoursAgo: 2);
        await SeedAsync(32, endedHoursAgo: 1);
        await SeedAsync(33, endedHoursAgo: 0.1);
        File.Delete(VideoPath(31));
        await File.WriteAllTextAsync(VideoPath(32) + RecordingTimeline.Suffix, "not json");
        // This recording starts ten minutes into the game.
        await File.WriteAllTextAsync(VideoPath(33) + RecordingTimeline.Suffix,
            """{"schema":1,"gameId":33,"fileName":"33.mp4","gameTimeAtVideoStart":600}""");
        foreach (var gameId in new long[] { 30, 31, 32, 33 })
            Found(gameId, Clip(1, 300), Clip(1, 700), Clip(1, 800, AiClipState.Kept));

        var session = await Reader().ReadAsync();

        Assert.Equal([(33, 700)], session.Clips.Where(c => c.State == AiClipState.New).Select(c => (c.GameId, c.AtS)));
        Assert.Equal(4, session.Clips.Count(c => c.State == AiClipState.Kept));
        Assert.Equal(1, session.Games.Single(g => g.GameId == 33).Lost);
        Assert.All(session.Games.Where(g => g.GameId != 33), g => Assert.Equal(2, g.Lost));
        var playable = Assert.Single(session.Games, g => g.VodPath is not null);
        Assert.Equal((33, VideoPath(33), 600), (playable.GameId, playable.VodPath, playable.GameTimeAtVideoStart));
    }

    [Fact]
    public async Task EveryGameSaysHowItsSearchWent_AlsoWithoutClips()
    {
        await ObjectiveAsync("Crash the wave");
        await SeedAsync(40, endedHoursAgo: 3);
        await SeedAsync(41, endedHoursAgo: 2);
        await SeedAsync(42, endedHoursAgo: 1);
        _storedAt = Now.AddMinutes(-30);
        Search(40, AiClipStatus.Failed, "quota");
        Search(41, AiClipStatus.Running, "");
        SignIn();

        var session = await Reader().ReadAsync();

        Assert.Empty(session.Clips);
        Assert.Equal([(42, AiClipSessionGameDto.Missed, ""), (41, AiClipStatus.Running, ""), (40, AiClipStatus.Failed, "quota")],
            session.Games.Select(g => (g.GameId, g.Search, g.Reason)));

        // The limit starts over at midnight UTC, two hours ago here. Deciding on a clip since then brings no refusal back.
        _storedAt = Now.AddHours(-3);
        Search(40, AiClipStatus.Running, "");
        var found = Clip(1, 100);
        Search(40, AiClipStatus.Failed, "quota", found);
        Assert.Equal((40, AiClipStatus.Failed, ""), (await Reader().ReadAsync()).Games.Select(g => (g.GameId, g.Search, g.Reason)).Last());
        _storedAt = Now;
        _store.SetState(40, found.Id, AiClipState.Dropped, null);
        Assert.Equal((40, AiClipStatus.Failed, ""), (await Reader().ReadAsync()).Games.Select(g => (g.GameId, g.Search, g.Reason)).Last());

        // A busy server is busy for minutes. A sign-in that ran out stays that way until the player signs in again.
        foreach (var (minutesAgo, reason, signedIn, told) in new[] { (5, "busy", true, "busy"), (30, "busy", true, ""),
            (30, "needs_login", false, "needs_login"), (30, "needs_login", true, "") })
        {
            _storedAt = Now.AddMinutes(-minutesAgo);
            Search(41, AiClipStatus.Running, "");
            Search(41, AiClipStatus.Failed, reason);
            SignIn(valid: signedIn);
            Assert.Equal(told, (await Reader().ReadAsync()).Games.Single(g => g.GameId == 41).Reason);
        }
    }

    [Fact]
    public async Task AGameWithoutASearch_GetsOneSoon_OrMissedIt_WhereSearchesStartByThemselves()
    {
        async Task<string[]> SearchesAsync() => [.. (await Reader().ReadAsync()).Games.Select(g => g.Search)];
        SignIn();
        await ObjectiveAsync("Crash the wave");
        await SeedAsync(44, endedHoursAgo: 3, recording: false);
        await SeedAsync(45, endedHoursAgo: 2);
        await SeedAsync(46, endedHoursAgo: 1);
        await SeedAsync(47, endedHoursAgo: 0.1, recording: false);

        Assert.Equal(["", "", "", ""], await SearchesAsync()); // nothing was ever searched for this account

        Found(46);
        // The newest game's recording is still being saved. The oldest never had one, so nothing was missed there.
        Assert.Equal([AiClipSessionGameDto.Soon, AiClipStatus.Done, AiClipSessionGameDto.Missed, ""], await SearchesAsync());
        Assert.All((await Reader().ReadAsync()).Games, g => Assert.Equal("", g.Reason));

        // The sign-in ran out during the evening: that is why the search never started.
        SignIn(valid: false);
        Assert.Equal(["", "", "needs_login", ""], (await Reader().ReadAsync()).Games.Select(g => g.Reason));
        // Nor will the newest game's start, now that its recording is saved. Signing in again changes nothing about that:
        // a recording is looked at once, right after it was saved.
        await RecordAsync(47);
        await SavedAsync(47, minutesAgo: 1);
        Assert.Equal((AiClipSessionGameDto.Missed, "needs_login"), (await Reader().ReadAsync()).Games.Select(g => (g.Search, g.Reason)).First());
        SignIn();
        Assert.Equal(AiClipSessionGameDto.Soon, (await SearchesAsync())[0]);
        await SavedAsync(47, minutesAgo: 4);
        Assert.Equal(AiClipSessionGameDto.Missed, (await SearchesAsync())[0]);

        // Nothing is missed by a player who signed out or turned the searches off.
        _scope.Config.Current.RiotSessionToken = "";
        Assert.Equal(["", AiClipStatus.Done, "", ""], await SearchesAsync());
        SignIn();
        _scope.Config.Current.AiClipsAutoEnabled = false;
        Assert.Equal(["", AiClipStatus.Done, "", ""], await SearchesAsync());
    }

    [Fact]
    public async Task AGameNoObjectiveCovers_HasNothingToSearchFor()
    {
        var shockwave = await ObjectiveAsync("Hold my shockwave");
        await _scope.Objectives.SetChampionsForObjectiveAsync(shockwave, ["Orianna"]);
        await SeedAsync(48, endedHoursAgo: 1);
        await SeedAsync(49, endedHoursAgo: 0.1);
        Search(48, AiClipStatus.Failed, "busy");
        SignIn();

        Assert.Equal([(49, AiClipStatus.Done), (48, AiClipStatus.Done)], (await Reader().ReadAsync()).Games.Select(g => (g.GameId, g.Search)));

        await _scope.Objectives.SetChampionsForObjectiveAsync(shockwave, ["Ahri"]);
        Assert.Equal([(49, AiClipSessionGameDto.Soon), (48, AiClipStatus.Failed)], (await Reader().ReadAsync()).Games.Select(g => (g.GameId, g.Search)));
    }

    [Fact]
    public async Task AFinishedSearchThatLeftOutAnObjective_IsOfferedAgain_ForTheSessionOnly()
    {
        async Task<IEnumerable<(long, string, string)>> SearchesAsync() =>
            (await Reader().ReadAsync()).Games.Select(g => (g.GameId, g.Search, g.Reason));
        async Task CreatedAsync(long objectiveId, double hoursAgo)
        {
            using var conn = _scope.ConnectionFactory.CreateConnection();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE objectives SET created_at = @at WHERE id = @id";
            cmd.Parameters.AddWithValue("@at", Now.AddHours(-hoursAgo).ToUnixTimeSeconds());
            cmd.Parameters.AddWithValue("@id", objectiveId);
            Assert.Equal(1, await cmd.ExecuteNonQueryAsync());
        }
        var positioning = await ObjectiveAsync("Watch the support");
        var fights = await _scope.Objectives.CreateWithPhasesAsync("Review mid game fights", "", "primary", "", "",
            practicePre: false, practiceIn: false, practicePost: true);
        await CreatedAsync(positioning, hoursAgo: 100);
        await CreatedAsync(fights, hoursAgo: 100);
        foreach (var (gameId, hoursAgo) in new[] { (90, 30.0), (91, 2.0), (92, 1.0) }) await SeedAsync(gameId, hoursAgo);
        await SeedAsync(93, endedHoursAgo: 0.1, recording: false);
        foreach (var gameId in new long[] { 90, 91, 92, 93 }) // searched before post-game objectives counted
            _store.Update(gameId, _ => new AiClipGame(gameId, positioning, "", AiClipStatus.Done, "none", 0, 0, [Clip(positioning, 100)], [],
                gameId == 92 ? [positioning, fights] : [positioning]));
        SignIn();

        // Only 91 lacks something that can be searched for now. The day before would use up the daily limit.
        Assert.Equal([(93, AiClipStatus.Done, "none"), (92, AiClipStatus.Done, "none"), (91, AiClipSessionGameDto.Missed, ""), (90, AiClipStatus.Done, "none")],
            await SearchesAsync());
        SignIn(valid: false);
        Assert.Contains((91, AiClipSessionGameDto.Missed, "needs_login"), await SearchesAsync());

        // An objective taken up after the game was never missing from its search.
        SignIn();
        await CreatedAsync(fights, hoursAgo: 0.5);
        Assert.Contains((91, AiClipStatus.Done, "none"), await SearchesAsync());
    }

    [Fact]
    public async Task AnEarlierGameWhoseSearchStopped_StaysUntilNothingIsLeftToLookFor()
    {
        var (first, second) = (await ObjectiveAsync("Crash the wave"), await ObjectiveAsync("Track the jungler"));
        void Stopped(long gameId, string status, params long[] searched) =>
            _store.Update(gameId, _ => new AiClipGame(gameId, first, "", status, "", 1, 0, [], [second], searched));
        await SeedAsync(80, endedHoursAgo: 50);
        await SeedAsync(81, endedHoursAgo: 40);
        await SeedAsync(82, endedHoursAgo: 30);
        await SeedAsync(83, endedHoursAgo: 1);
        Stopped(80, AiClipStatus.Failed, first);
        Stopped(81, AiClipStatus.Failed, first, second); // a finished game that was searched once more
        Stopped(82, AiClipStatus.Cancelled, first);      // the player's own decision
        Stopped(83, AiClipStatus.Cancelled, first);

        var session = await Reader().ReadAsync();

        Assert.Equal([(83, true, AiClipStatus.Cancelled), (80, false, AiClipStatus.Failed)],
            session.Games.Select(g => (g.GameId, g.InSession, g.Search)));
    }

    [Fact]
    public async Task TheSessionIsOver_OnceThePlayerHasStopped()
    {
        async Task<bool> OverAsync() => (await Reader().ReadAsync()).Over;
        async Task FinishAsync(DateTimeOffset at)
        {
            var day = Now.LocalDateTime.AddDays(-1).ToString("yyyy-MM-dd");
            await _scope.SessionLog.SaveSessionDebriefAsync(day, 7);
            using var conn = _scope.ConnectionFactory.CreateConnection();
            await conn.OpenAsync();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE sessions SET ended_at = @at WHERE date = @day";
            cmd.Parameters.AddWithValue("@at", at.ToUnixTimeSeconds());
            cmd.Parameters.AddWithValue("@day", day);
            await cmd.ExecuteNonQueryAsync();
        }

        Assert.False(await OverAsync()); // no games at all
        await SeedAsync(60, endedHoursAgo: 1);
        _live.SetLcuConnected(true);
        Assert.True(await OverAsync()); // an hour without a game

        await SeedAsync(61, endedHoursAgo: 0.2);
        Assert.False(await OverAsync()); // the next queue may be minutes away
        _live.SetLcuConnected(false, Now.AddSeconds(-30));
        Assert.False(await OverAsync()); // one failed check looks the same
        _live.SetLcuConnected(true);
        _live.SetLcuConnected(false, Now.AddMinutes(-2));
        _live.SetLcuConnected(false, Now);
        Assert.True(await OverAsync());

        _live.SetLcuConnected(true);
        await FinishAsync(Now.AddHours(-0.5));
        Assert.False(await OverAsync()); // finished, then played one more
        await FinishAsync(Now.AddHours(-0.1));
        Assert.True(await OverAsync()); // finished after midnight, on the row of the evening before
    }

    [Fact]
    public async Task ASessionOfDaysAgo_IsNoLongerOffered()
    {
        await SeedAsync(70, endedHoursAgo: 73);
        Found(70, Clip(1, 300));
        var session = await Reader().ReadAsync();
        Assert.Empty(session.Games);
        Assert.Empty(session.Clips);
        Assert.False(session.Over);

        // Its last game decides.
        await SeedAsync(71, endedHoursAgo: 71);
        Assert.Equal([(71, true), (70, true)], (await Reader().ReadAsync()).Games.Select(g => (g.GameId, g.InSession)));
    }

    [Fact]
    public async Task HiddenGamesAndRemakes_AreLeftOut()
    {
        await SeedAsync(50, endedHoursAgo: 3);
        await SeedAsync(51, endedHoursAgo: 2);
        await SeedAsync(52, endedHoursAgo: 1);
        foreach (var gameId in new long[] { 50, 51, 52 }) Found(gameId, Clip(1, 300));
        await _scope.Games.SetHiddenAsync(51, true);
        await _scope.Games.SetRemakeVerdictAsync(52, true, false, "eog");

        var session = await Reader().ReadAsync();

        Assert.Equal([50], session.Games.Select(g => g.GameId));
        Assert.Equal([50], session.Clips.Select(c => c.GameId));
    }

    [Fact]
    public async Task ADeletedObjective_KeepsTheTitleItWasSearchedWith_AndARenamedOneShowsItsNewTitle()
    {
        var objective = await ObjectiveAsync("New title");
        await SeedAsync(60, endedHoursAgo: 1);
        Found(60, Clip(9999, 100, objective: "Deleted since"), Clip(objective, 200, objective: "Old title"));

        var session = await Reader().ReadAsync();

        Assert.Equal(["New title", "Deleted since"], session.Clips.Select(c => c.Objective));
    }

    [Fact]
    public async Task PlayingIsReported_AndNoGamesIsAnEmptySession()
    {
        Assert.False((await Reader().ReadAsync()).Playing);
        _live.SetGameInProgress(true);

        var session = await Reader().ReadAsync();

        Assert.True(session.Playing);
        Assert.Empty(session.Games);
        Assert.Empty(session.Clips);
        Assert.Equal("", session.ErrorText);
    }
}
