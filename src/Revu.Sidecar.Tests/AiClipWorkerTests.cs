using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using Revu.Core.Data.Repositories;
using Revu.Core.Models;
using Revu.Core.Services;
using Xunit;

namespace Revu.Sidecar.Tests;

/// <summary>AI clip finding end to end in the sidecar, with the server, the video reader and ffmpeg faked.</summary>
public sealed class AiClipWorkerTests : IAsyncLifetime
{
    private const long GameId = 4242;

    private sealed class FakeServer : IAiClipClient
    {
        public AiClipAccess Access { get; set; } = new(true, true);
        public Exception? AccessError { get; set; }
        public Exception? Error { get; set; }
        /// <summary>The learning objective the AI gives no usable answer for.</summary>
        public string? Unanswered { get; set; }
        /// <summary>The learning objective no recording can show.</summary>
        public string? NotVisible { get; set; }
        public List<string> Asked { get; } = [];

        public Task<AiClipAccess> GetAccessAsync(string token, CancellationToken ct) =>
            AccessError is null ? Task.FromResult(Access) : throw AccessError;
        public Task<AiClipPlan> PlanAsync(string objective, string details, string role, int durationS, string token, CancellationToken ct)
        {
            lock (Asked) Asked.Add(objective);
            if (objective == Unanswered) throw new AiClipException(AiClipErrorKind.NoAnswer, "422");
            return Error is null ? Task.FromResult(new AiClipPlan(objective != NotVisible, false, "counts", 0, 350, 5, "best", 5)) : throw Error;
        }
        public Task<IReadOnlyList<double>> ScanAsync(AiClipGoal goal, IReadOnlyList<AiClipFrame> frames, IReadOnlyList<AiClipEvent> events,
            string token, CancellationToken ct) => Task.FromResult<IReadOnlyList<double>>([100, 200]);
        public Task<AiClipVerdict> LookAsync(AiClipGoal goal, double at, IReadOnlyList<AiClipFrame> frames, string token, CancellationToken ct) =>
            Task.FromResult(new AiClipVerdict(true, 90, at));
    }

    private sealed class FakeFrames : IAiClipFrameReader
    {
        public Func<CancellationToken, Task>? OnRead { get; set; }
        public int Reads;
        public async Task<IReadOnlyList<AiClipFrame>> ReadAsync(string videoPath, double startS, double endS, int everyS, int width, int height, CancellationToken ct)
        {
            Interlocked.Increment(ref Reads);
            if (OnRead is not null) await OnRead(ct);
            return [new(startS + 1, [1])];
        }
    }

    private sealed class FakeClips : IClipService
    {
        public List<(int Start, int End)> Cuts { get; } = [];
        public Task<string?> FindFfmpegAsync() => Task.FromResult<string?>("ffmpeg");
        public Task<string?> ExtractClipAsync(string vodPath, int startS, int endS, string champion, string? outputFolder = null, CancellationToken ct = default)
        {
            Cuts.Add((startS, endS));
            return Task.FromResult<string?>(Path.Combine(Path.GetTempPath(), $"clip_{startS}_{endS}.mp4"));
        }
        public Task EnforceFolderSizeLimitAsync(string folder, long maxSizeBytes, string? justWritten = null, CancellationToken ct = default) => Task.CompletedTask;
    }

    private readonly SidecarWriteScope _scope = new();
    private readonly string _root = Path.Combine(Path.GetTempPath(), "Revu.Sidecar.Tests", "ai-clips-" + Guid.NewGuid().ToString("N"));
    private readonly SidecarBackgroundWork _work = new(NullLogger<SidecarBackgroundWork>.Instance);
    private readonly FakeServer _server = new();
    private readonly FakeFrames _frames = new();
    private readonly FakeClips _clips = new();
    private readonly AiClipStore _store;
    private AiClipWorker _worker = null!;
    private long _objectiveId;
    private volatile bool _playing;
    private readonly SidecarEventHub _hub = new();

    public AiClipWorkerTests()
    {
        Directory.CreateDirectory(_root);
        _store = new AiClipStore(Path.Combine(_root, "ai-clips.json"), NullLogger<AiClipStore>.Instance);
    }

    public async Task InitializeAsync()
    {
        await _scope.InitializeAsync();
        await _scope.SeedGameAsync(gameId: GameId, durationSeconds: 1800);
        var video = Path.Combine(_root, "game.mp4");
        await File.WriteAllTextAsync(video, "not really a video");
        await _scope.Vod.LinkVodAsync(GameId, video, fileSize: 10, durationSeconds: 1800);
        _objectiveId = await _scope.Objectives.CreateWithPhasesAsync("Trade when they miss", "", "primary", "", "",
            practicePre: false, practiceIn: true, practicePost: false);
        _scope.Config.Current.ClipsFolder = _root;
        _scope.Config.Current.RiotSessionToken = "session-token";
        _scope.Config.Current.RiotSessionExpiresAt = DateTimeOffset.UtcNow.AddDays(7).ToUnixTimeSeconds();
        _worker = NewWorker();
    }

    public async Task DisposeAsync()
    {
        await _work.StopAsync(CancellationToken.None);
        _scope.Dispose();
        try { Directory.Delete(_root, recursive: true); } catch (IOException) { }
    }

    private AiClipWorker NewWorker(SidecarBackgroundWork? work = null) => new(_store, _server, _frames, new AiClipFinder(_server, NullLogger<AiClipFinder>.Instance),
        _scope.Games, _scope.Vod, _scope.Objectives, _scope.Evidence, _scope.ReviewDrafts, new GameEventsRepository(_scope.ConnectionFactory),
        _clips, _scope.Config, () => Task.CompletedTask, () => _playing, _hub, work ?? _work, NullLogger<AiClipWorker>.Instance)
    {
        Settle = TimeSpan.Zero,
        PollEvery = TimeSpan.FromMilliseconds(10),
    };

    private async Task<AiClipGame> WaitAsync(string status)
    {
        for (var i = 0; i < 500; i++)
        {
            if (_store.Get(GameId) is { } game && game.Status == status) return game;
            await Task.Delay(20);
        }
        throw new TimeoutException($"Never {status}; last was {_store.Get(GameId)?.Status ?? "nothing"}.");
    }

    private async Task<AiClipGame> FoundAsync()
    {
        _worker.Start();
        Assert.True((await _worker.FindAsync(GameId, null, CancellationToken.None)).Ok);
        return await WaitAsync(AiClipStatus.Done);
    }

    [Fact]
    public async Task Find_SuggestsMoments_AndCutsNothing()
    {
        var game = await FoundAsync();

        Assert.Equal([(100, 85, 110), (200, 185, 210)], game.Clips.Select(c => (c.AtS, c.StartS, c.EndS)));
        Assert.All(game.Clips, c => Assert.Equal((AiClipState.New, _objectiveId), (c.State, c.ObjectiveId)));
        Assert.Empty(_clips.Cuts);
        Assert.Empty(await _scope.Vod.GetBookmarksAsync(GameId));
    }

    [Fact]
    public async Task Keep_SavesTheClipOnce_WithThePlayersWords()
    {
        var clip = (await FoundAsync()).Clips[0];

        var first = await _worker.KeepAsync(GameId, clip.Id, "  Never stand in W range  ", CancellationToken.None);
        var second = await _worker.KeepAsync(GameId, clip.Id, "again", CancellationToken.None);

        Assert.True(first.Ok);
        Assert.Equal(first.BookmarkId, second.BookmarkId);
        Assert.Equal([(85, 110)], _clips.Cuts);
        var bookmark = Assert.Single(await _scope.Vod.GetBookmarksAsync(GameId));
        Assert.Equal("Never stand in W range", bookmark.Note);
        Assert.Equal(_objectiveId, bookmark.ObjectiveId);
        Assert.Equal(AiClipState.Kept, _store.Get(GameId)!.Clips[0].State);
        Assert.False((await _worker.DropAsync(GameId, clip.Id, true)).Ok);
    }

    [Fact]
    public async Task SearchingAgain_NeverOffersADecidedMomentTwice()
    {
        var clip = (await FoundAsync()).Clips[0];
        Assert.True((await _worker.DropAsync(GameId, clip.Id, true)).Ok);

        await _worker.FindAsync(GameId, null, CancellationToken.None);
        var game = await WaitAsync(AiClipStatus.Done);

        Assert.Equal([(100, AiClipState.Dropped), (200, AiClipState.New)], game.Clips.Select(c => (c.AtS, c.State)));
        Assert.True((await _worker.DropAsync(GameId, clip.Id, false)).Ok);
        Assert.Equal(AiClipState.New, _store.Get(GameId)!.Clips[0].State);
    }

    /// <summary>What the review queue says: a reviewed game has left it.</summary>
    private async Task<bool> ReviewedAsync() => (await _scope.Games.GetUnreviewedGamesAsync(days: 3650)).All(g => g.GameId != GameId);

    private async Task WaitReviewedAsync()
    {
        for (var i = 0; i < 500 && !await ReviewedAsync(); i++) await Task.Delay(20);
        Assert.True(await ReviewedAsync());
    }

    private AiClipSuggestion Clip(string id, string state) => new(id, _objectiveId, "Trade when they miss", 100, 85, 110, 90, state);

    [Fact]
    public async Task TheLastDecision_MarksTheGameReviewed_AndTellsOpenPages()
    {
        var (events, subscription) = _hub.Subscribe();
        using var _ = subscription;
        var clips = (await FoundAsync()).Clips;

        Assert.True((await _worker.KeepAsync(GameId, clips[0].Id, "Never stand in W range", CancellationToken.None)).Ok);
        Assert.False(await ReviewedAsync()); // one is still to look at
        Assert.True((await _worker.DropAsync(GameId, clips[1].Id, true)).Ok);

        Assert.True(await ReviewedAsync());
        Assert.Equal((1, ""), ((await _scope.Games.GetAsync(GameId))!.Rating, (await _scope.Games.GetAsync(GameId))!.ReviewNotes));
        var told = new List<string>();
        while (events.TryRead(out var e)) if (e.Type == "gameReviewed") told.Add(JsonSerializer.Serialize(e.Payload));
        Assert.Equal("""{"gameId":4242,"reviewed":true}""", Assert.Single(told));
    }

    [Fact]
    public async Task Undo_MakesTheGameWaitAgain_ButNeverTouchesThePlayersOwnReview()
    {
        var clips = (await FoundAsync()).Clips;
        foreach (var clip in clips) await _worker.DropAsync(GameId, clip.Id, true);
        Assert.True(await ReviewedAsync());

        await _worker.DropAsync(GameId, clips[1].Id, false);
        Assert.False(await ReviewedAsync());

        // Decided again, and then reviewed by hand: that review is the player's.
        await _worker.DropAsync(GameId, clips[1].Id, true);
        await _scope.Games.UpdateReviewAsync(GameId, new GameReview { Rating = 1, Notes = "Track the jungler." });
        await _worker.DropAsync(GameId, clips[1].Id, false);
        Assert.Equal((1, "Track the jungler."), ((await _scope.Games.GetAsync(GameId))!.Rating, (await _scope.Games.GetAsync(GameId))!.ReviewNotes));
    }

    [Fact]
    public async Task AGameReviewedBeforeItsClips_StaysReviewed_WhenAClipComesBack()
    {
        var clips = (await FoundAsync()).Clips;
        await _scope.Games.UpdateReviewAsync(GameId, new GameReview { Rating = 1 }); // saved with nothing typed
        foreach (var clip in clips) await _worker.DropAsync(GameId, clip.Id, true);
        await _worker.DropAsync(GameId, clips[0].Id, false);

        Assert.True(await ReviewedAsync());
    }

    [Fact]
    public async Task WhileASearchStillLooks_TheGameWaits_AndIsMarkedWhenItEnds()
    {
        var second = await AddObjectiveAsync("Track the jungler");
        _server.NotVisible = "Track the jungler";
        _playing = true; // the search cannot go on yet
        _store.Update(GameId, _ => new AiClipGame(GameId, second, "Track the jungler", AiClipStatus.Queued, "", 0, 0,
            [Clip("a", AiClipState.New)], [second], [_objectiveId]));
        _worker.Start();

        await _worker.DropAsync(GameId, "a", true);
        Assert.False(await ReviewedAsync()); // more clips may come

        _playing = false;
        await WaitAsync(AiClipStatus.Done);
        await WaitReviewedAsync();
    }

    [Fact]
    public async Task GamesGoneThroughBefore_AreMarkedAtTheNextStart_Once()
    {
        _store.Update(GameId, _ => new AiClipGame(GameId, _objectiveId, "Trade when they miss", AiClipStatus.Done, "", 0, 0,
            [Clip("a", AiClipState.Kept), Clip("b", AiClipState.Dropped)]));
        var before = _store.Get(GameId)!;
        _worker.Start();
        await WaitReviewedAsync();
        for (var i = 0; i < 200 && _store.Get(GameId)!.MarkedReviewed is null; i++) await Task.Delay(10);
        // Not a decision: the clips page would list a game with a new time again.
        Assert.Equal((before.UpdatedAt, before.StatusAt, true), (_store.Get(GameId)!.UpdatedAt, _store.Get(GameId)!.StatusAt, _store.Get(GameId)!.MarkedReviewed));

        // The player deletes that review. Neither a restart nor a search that finds nothing new brings it back.
        await _scope.Games.UpdateReviewAsync(GameId, new GameReview());
        for (var i = 0; i < 200 && _work.HasOutstandingWork; i++) await Task.Delay(10);
        _worker = NewWorker();
        _worker.Start();
        _server.NotVisible = "Trade when they miss";
        await _worker.FindAsync(GameId, null, CancellationToken.None);
        await WaitAsync(AiClipStatus.Done);
        for (var i = 0; i < 200 && _work.HasOutstandingWork; i++) await Task.Delay(10);
        Assert.False(await ReviewedAsync());
    }

    [Fact]
    public async Task ClipsAlone_DoNotFinishAReview_ThatNeedsNotes()
    {
        _scope.Config.Current.RequireReviewNotes = true;
        foreach (var clip in (await FoundAsync()).Clips) await _worker.DropAsync(GameId, clip.Id, true);

        Assert.False(await ReviewedAsync());
    }

    [Fact]
    public async Task AGameWithoutClips_IsNotReviewed()
    {
        _server.NotVisible = "Trade when they miss";
        Assert.Empty((await FoundAsync()).Clips);
        for (var i = 0; i < 200 && _work.HasOutstandingWork; i++) await Task.Delay(10);

        Assert.False(await ReviewedAsync());
    }

    private Task<long> AddObjectiveAsync(string title, string phase = ObjectivePhases.InGame) => _scope.Objectives.CreateWithPhasesAsync(title, "", "primary", "", "",
        practicePre: phase == ObjectivePhases.PreGame, practiceIn: phase == ObjectivePhases.InGame, practicePost: phase == ObjectivePhases.PostGame);

    [Theory]
    [InlineData(false)] // from Find clips
    [InlineData(true)]  // by itself, once the recording is saved
    public async Task ASearch_CoversEveryActiveObjective_WhateverPhaseItIsPracticedIn(bool byItself)
    {
        var fights = await AddObjectiveAsync("Review mid game fights", ObjectivePhases.PostGame);
        var plan = await AddObjectiveAsync("Sleep before the first queue", ObjectivePhases.PreGame);
        await _scope.Objectives.SetChampionsForObjectiveAsync(await AddObjectiveAsync("Someone else's combo"), ["Yasuo"]);
        await _scope.Objectives.SetPriorityAsync(fights);
        _server.NotVisible = "Sleep before the first queue";

        _worker.Start();
        if (byItself) _worker.OnRecordingSaved(GameId);
        else Assert.True((await _worker.FindAsync(GameId, null, CancellationToken.None)).Ok);
        var game = await WaitAsync(AiClipStatus.Done);

        Assert.Equal("Review mid game fights", _server.Asked[0]); // the main one first
        Assert.Equal(["Review mid game fights", "Sleep before the first queue", "Trade when they miss"], _server.Asked.Order(StringComparer.Ordinal));
        Assert.Equal([(fights, 2), (_objectiveId, 2)], game.Clips.GroupBy(c => c.ObjectiveId).Select(g => (g.Key, g.Count())).OrderByDescending(g => g.Key));
        Assert.Contains(game.Clips, c => c.ObjectiveId == fights && c.Objective == "Review mid game fights");
        // One that no recording can show costs the others nothing and is not asked for again.
        Assert.Equal([_objectiveId, fights, plan], game.Finished().Order());
        Assert.Equal(("", 0), (game.Reason, (await _worker.GetStatusAsync(GameId, CancellationToken.None)).More));
    }

    [Fact]
    public async Task SearchingAgain_StartsWithTheObjectivesNotSearchedYet()
    {
        // A record 4.9.0 wrote: one objective, no lists, a clip still undecided.
        var old = new AiClipSuggestion("old", _objectiveId, "Trade when they miss", 300, 285, 310, 90);
        _store.Update(GameId, _ => new AiClipGame(GameId, _objectiveId, "Trade when they miss", AiClipStatus.Done, "", 1, 0, [old]));
        var second = await AddObjectiveAsync("Track the jungler");
        Assert.Equal(1, (await _worker.GetStatusAsync(GameId, CancellationToken.None)).More);

        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);
        for (var i = 0; i < 500 && _store.Get(GameId)!.Status != AiClipStatus.Done; i++) await Task.Delay(20);

        Assert.Equal(["Track the jungler"], _server.Asked);
        Assert.Contains(_store.Get(GameId)!.Clips, c => c.Id == "old");
        Assert.Equal([_objectiveId, second], _store.Get(GameId)!.Finished());
    }

    [Fact]
    public async Task AnObjectiveWithoutAnAnswer_CostsNoOther_AndIsAllThatIsSearchedAgain()
    {
        await AddObjectiveAsync("Track the jungler");
        _server.Unanswered = "Trade when they miss";
        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);

        var game = await WaitAsync(AiClipStatus.Failed);
        Assert.Equal(("failed", 1), (game.Reason, (await _worker.GetStatusAsync(GameId, CancellationToken.None)).More));
        Assert.Equal(["Track the jungler", "Track the jungler"], game.Clips.Select(c => c.Objective));

        _server.Unanswered = null;
        _server.Asked.Clear();
        await _worker.FindAsync(GameId, null, CancellationToken.None);

        game = await WaitAsync(AiClipStatus.Done);
        Assert.Equal(["Trade when they miss"], _server.Asked);
        Assert.Equal((4, 2), (game.Clips.Count, game.Finished().Count));
    }

    [Fact]
    public async Task AnObjectiveWithoutAnAnswer_IsNotForgotten_WhenTheAppClosesDuringTheNextOne()
    {
        await AddObjectiveAsync("Track the jungler");
        _server.Unanswered = "Trade when they miss";
        var reading = new TaskCompletionSource();
        _frames.OnRead = ct => { reading.TrySetResult(); return Task.Delay(Timeout.Infinite, ct); };
        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);
        await reading.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await _work.StopAsync(CancellationToken.None);
        Assert.Equal(AiClipStatus.Running, _store.Get(GameId)!.Status);

        _frames.OnRead = null;
        _server.Asked.Clear();
        var later = new SidecarBackgroundWork(NullLogger<SidecarBackgroundWork>.Instance);
        var worker = NewWorker(later);
        worker.Start();

        var game = await WaitAsync(AiClipStatus.Failed);
        Assert.Equal(["Track the jungler", "Trade when they miss"], _server.Asked);
        Assert.Equal(("failed", 1), (game.Reason, (await worker.GetStatusAsync(GameId, CancellationToken.None)).More));
        Assert.Equal(["Track the jungler", "Track the jungler"], game.Clips.Select(c => c.Objective));
        await later.StopAsync(CancellationToken.None);
    }

    [Fact]
    public async Task AnInterruptedSearch_GoesOnWithTheObjectivesLeft()
    {
        var second = await AddObjectiveAsync("Track the jungler");
        _store.Update(GameId, _ => new AiClipGame(GameId, second, "Track the jungler", AiClipStatus.Running, "", 1, 0, [], [second], [_objectiveId]));
        _worker.Start();
        await WaitAsync(AiClipStatus.Done);

        Assert.Equal(["Track the jungler"], _server.Asked);
    }

    [Fact]
    public async Task SavedRecording_StartsByItself()
    {
        _worker.Start();
        _worker.OnRecordingSaved(GameId);

        Assert.Equal(2, (await WaitAsync(AiClipStatus.Done)).Clips.Count);
    }

    [Theory]
    [InlineData(false, true, true)]
    [InlineData(true, false, true)]
    [InlineData(true, true, false)]
    public async Task SavedRecording_DoesNothing_WhenOffOrNotAllowed(bool setting, bool allowed, bool on)
    {
        _scope.Config.Current.AiClipsAutoEnabled = setting;
        _server.Access = new(allowed, on);
        _worker.Start();
        _worker.OnRecordingSaved(GameId);
        for (var i = 0; i < 100 && _work.HasOutstandingWork; i++) await Task.Delay(10);

        Assert.Null(_store.Get(GameId));
        Assert.Empty(_server.Asked);
    }

    [Fact]
    public async Task ASearchedGame_IsNotSearchedAgainByItself()
    {
        await FoundAsync();
        _worker.OnRecordingSaved(GameId);
        for (var i = 0; i < 100 && _work.HasOutstandingWork; i++) await Task.Delay(10);

        Assert.Single(_server.Asked);
    }

    [Fact]
    public async Task NothingRuns_WhileLeagueIsOpenInAGame()
    {
        _playing = true;
        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);
        await Task.Delay(100);

        Assert.True((await _worker.GetStatusAsync(GameId, CancellationToken.None)).Waiting);
        Assert.Empty(_server.Asked);
        Assert.Equal(0, _frames.Reads);

        _playing = false;
        await WaitAsync(AiClipStatus.Done);
    }

    [Fact]
    public async Task AMatchStarting_StopsTheVideoReader_AndItIsReadAgainLater()
    {
        var started = new TaskCompletionSource();
        var stopped = new TaskCompletionSource();
        _frames.OnRead = async ct =>
        {
            if (started.Task.IsCompleted) return;
            started.SetResult();
            try { await Task.Delay(Timeout.Infinite, ct); }
            finally { stopped.SetResult(); }
        };
        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10));

        _playing = true;
        await stopped.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(AiClipStatus.Running, _store.Get(GameId)!.Status);
        Assert.Equal(1, _frames.Reads);

        _playing = false;
        Assert.Equal(2, (await WaitAsync(AiClipStatus.Done)).Clips.Count);
    }

    [Fact]
    public async Task Cancel_StopsARunningSearch()
    {
        var started = new TaskCompletionSource();
        _frames.OnRead = ct => { started.TrySetResult(); return Task.Delay(Timeout.Infinite, ct); };
        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10));

        Assert.True(_worker.Cancel(GameId));
        for (var i = 0; i < 200 && _work.HasOutstandingWork; i++) await Task.Delay(10);

        Assert.Equal(AiClipStatus.Cancelled, _store.Get(GameId)!.Status);
        Assert.False(_worker.Cancel(GameId));
    }

    [Fact]
    public async Task ServerErrors_AreReportedByName()
    {
        _server.Error = new AiClipException(AiClipErrorKind.Quota, "429");
        _worker.Start();
        await _worker.FindAsync(GameId, null, CancellationToken.None);

        Assert.Equal("quota", (await WaitAsync(AiClipStatus.Failed)).Reason);
    }

    [Theory]
    [InlineData(1, AiClipStatus.Done)]
    [InlineData(2, AiClipStatus.Failed)]
    public async Task AnInterruptedSearch_StartsOverOnlyOnce(int attempts, string expected)
    {
        _store.Update(GameId, _ => new AiClipGame(GameId, _objectiveId, "Trade when they miss", AiClipStatus.Running, "", attempts, 0, []));
        _worker.Start();

        await WaitAsync(expected);
        Assert.Equal(expected == AiClipStatus.Done ? 1 : 0, _server.Asked.Count);
    }

    [Fact]
    public async Task Find_SaysWhyItCannotStart()
    {
        await _scope.Objectives.DeleteAsync(_objectiveId);
        Assert.Equal("no_objective", (await _worker.FindAsync(GameId, null, CancellationToken.None)).Error);
        Assert.Equal("not_found", (await _worker.FindAsync(1, null, CancellationToken.None)).Error);

        _scope.Config.Current.RiotSessionToken = "";
        Assert.Equal("needs_login", (await _worker.FindAsync(GameId, null, CancellationToken.None)).Error);
        Assert.False((await _worker.GetStatusAsync(GameId, CancellationToken.None)).Allowed);
    }

    [Theory]
    [InlineData(AiClipErrorKind.Busy, "busy")]
    [InlineData(AiClipErrorKind.NeedsLogin, "needs_login")]
    public async Task Find_TellsAServerThatDidNotAnswer_FromOneThatSaidNo(AiClipErrorKind kind, string error)
    {
        _server.AccessError = new AiClipException(kind, "no answer");
        Assert.Equal(error, (await _worker.FindAsync(GameId, null, CancellationToken.None)).Error);
        Assert.False((await _worker.GetStatusAsync(GameId, CancellationToken.None)).Allowed);

        _server.AccessError = null;
        _server.Access = new(false, true);
        Assert.Equal("not_allowed", (await _worker.FindAsync(GameId, null, CancellationToken.None)).Error);
        Assert.Null(_store.Get(GameId));
    }

    [Fact]
    public void AnUnreadableStore_StartsEmpty()
    {
        var path = Path.Combine(_root, "broken.json");
        File.WriteAllText(path, "{ nope");
        var store = new AiClipStore(path, NullLogger<AiClipStore>.Instance);

        Assert.Empty(store.Snapshot());
        store.Update(7, _ => new AiClipGame(7, 1, "x", AiClipStatus.Queued, "", 0, 0, []));
        Assert.NotNull(store.Get(7));
    }
}
