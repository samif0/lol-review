using CommunityToolkit.Mvvm.Messaging;
using Revu.Core.Lcu;
using Revu.Core.Models;
using Revu.Core.Services;
using Microsoft.Extensions.Logging.Abstractions;

namespace Revu.Core.Tests;

public sealed partial class GameMonitorServiceTests
{
    [Fact]
    public async Task TickOnceAsync_BacksOffAfterMissingCredentials()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery();
        var lcuClient = new FakeLcuClient();

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            new FakeGameEndCaptureService(),
            new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync();
        await service.TickOnceAsync();

        Assert.Equal(1, credentialDiscovery.FindCredentialsCalls);
        Assert.Empty(collector.ConnectionChanges);
    }

    [Fact]
    public async Task TickOnceAsync_SendsChampSelectStartAndCancelMessages()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420,
            Phases = new Queue<GamePhase>([GamePhase.ChampSelect, GamePhase.Lobby]),
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            new FakeGameEndCaptureService(),
            new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync();
        await service.TickOnceAsync();

        Assert.Single(collector.ConnectionChanges);
        Assert.True(collector.ConnectionChanges[0].IsConnected);

        var champSelectStarted = Assert.Single(collector.ChampSelectStarted);
        Assert.Equal(420, champSelectStarted.QueueId);
        Assert.Single(collector.ChampSelectCancelled);
    }

    [Fact]
    public async Task TickOnceAsync_ReFiresChampSelect_WhenFirstSnapshotFailed()
    {
        // F5: if the snapshot fetch throws the instant champ select opens (LCU not
        // ready yet), the started message never sends — but the recovery path must
        // re-fire on the next tick WHILE STILL in champ select, so the pre-game
        // page isn't lost for the whole game.
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420,
            // Two champ-select ticks in a row (no transition between them).
            Phases = new Queue<GamePhase>([GamePhase.ChampSelect, GamePhase.ChampSelect]),
            ThrowOnNextSnapshot = true, // first tick's HandleChampSelectStarted throws
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            new FakeGameEndCaptureService(),
            new FakeMatchHistoryReconciliationService());

        // Tick 1 — ChampSelect, but snapshot throws. In production the ExecuteAsync
        // loop swallows this; here we catch it directly. The key effect: no message
        // sent AND ChampSelectNotified stays false.
        try { await service.TickOnceAsync(); } catch (HttpRequestException) { }
        Assert.Empty(collector.ChampSelectStarted);

        // Tick 2 — still ChampSelect, snapshot now succeeds → recovery re-fires
        // (driven by !ChampSelectNotified even without a fresh phase transition).
        await service.TickOnceAsync();
        Assert.Single(collector.ChampSelectStarted);
        Assert.Equal(420, collector.ChampSelectStarted[0].QueueId);
    }

    [Fact]
    public async Task TickOnceAsync_PublishesGameEndedMessageFromCapturedStats()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([GamePhase.EndOfGame]),
        };
        var captureService = new FakeGameEndCaptureService
        {
            Result = TestGameStatsFactory.Create(9001, champion: "Ahri")
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            captureService,
            new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync();

        var endedMessage = Assert.Single(collector.GameEnded);
        Assert.Equal(9001, endedMessage.Stats.GameId);
        Assert.Equal("Ahri", endedMessage.Stats.ChampionName);
    }

    [Fact]
    public async Task TickOnceAsync_PublishesGameEndedMessageWhenEnteringPreEndOfGame()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([GamePhase.InProgress, GamePhase.PreEndOfGame]),
        };
        var captureService = new FakeGameEndCaptureService
        {
            Result = TestGameStatsFactory.Create(9002, champion: "KaiSa")
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            captureService,
            new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync();
        await service.TickOnceAsync();

        var endedMessage = Assert.Single(collector.GameEnded);
        Assert.Equal(9002, endedMessage.Stats.GameId);
        Assert.Equal("KaiSa", endedMessage.Stats.ChampionName);
    }

    [Fact]
    public async Task TickOnceAsync_ReconcilesMissedGameAfterLeavingPreEndOfGame()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([GamePhase.PreEndOfGame, GamePhase.Lobby]),
        };
        var candidate = new MissedGameCandidate(7002, 1_710_000_000, TestGameStatsFactory.Create(7002));
        var reconciliationService = new FakeMatchHistoryReconciliationService
        {
            Result = [candidate]
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            new FakeGameEndCaptureService(),
            reconciliationService);

        await service.TickOnceAsync();
        await service.TickOnceAsync();

        var detected = Assert.Single(collector.MissedGamesDetected);
        var missedCandidate = Assert.Single(detected.Games);
        Assert.Equal(7002, missedCandidate.GameId);
    }

    [Fact]
    public async Task TickOnceAsync_PublishesMissedGamesDuringStartupReconciliation()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([GamePhase.Lobby, GamePhase.Lobby]),
        };
        var candidate = new MissedGameCandidate(7001, 1_710_000_000, TestGameStatsFactory.Create(7001));
        var reconciliationService = new FakeMatchHistoryReconciliationService
        {
            Result = [candidate]
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            new FakeGameEndCaptureService(),
            reconciliationService);

        await service.TickOnceAsync();
        Assert.Empty(collector.MissedGamesDetected);

        await service.TickOnceAsync();

        var detected = Assert.Single(collector.MissedGamesDetected);
        var missedCandidate = Assert.Single(detected.Games);
        Assert.Equal(7001, missedCandidate.GameId);
    }

    [Fact]
    public async Task TickOnceAsync_DetectsDisconnectAndReconnects()
    {
        // Regression test for the bug where GetGameflowPhaseAsync swallowed exceptions,
        // leaving IsConnected=true permanently and blocking credential re-discovery.
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([GamePhase.Lobby]),
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            new FakeGameEndCaptureService(), new FakeMatchHistoryReconciliationService());

        // First tick — connects and gets Lobby phase
        await service.TickOnceAsync();
        Assert.Single(collector.ConnectionChanges, m => m.IsConnected);

        // Simulate client going away: next GetGameflowPhaseAsync will throw
        lcuClient.ThrowOnNextPhase = true;

        // Second tick — phase call throws, must detect disconnect
        await service.TickOnceAsync();
        Assert.Contains(collector.ConnectionChanges, m => !m.IsConnected);

        // Third tick — credentials found again, reconnects
        lcuClient.ThrowOnNextPhase = false;
        lcuClient.IsConnected = true;
        lcuClient.Phases = new Queue<GamePhase>([GamePhase.Lobby]);
        await service.TickOnceAsync();

        Assert.Equal(2, collector.ConnectionChanges.Count(static m => m.IsConnected));
    }

    [Fact]
    public async Task TickOnceAsync_FullGameLifecycle_FiresEventsInOrder()
    {
        // Covers the critical path: app start → champ select → in game → post game
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420,
            Phases = new Queue<GamePhase>([
                GamePhase.Lobby,
                GamePhase.ChampSelect,
                GamePhase.InProgress,
                GamePhase.InProgress,
                GamePhase.EndOfGame,
                GamePhase.Lobby,
            ]),
        };
        var captureService = new FakeGameEndCaptureService
        {
            Result = TestGameStatsFactory.Create(5001, champion: "Jinx")
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            captureService, new FakeMatchHistoryReconciliationService());

        // Tick 1 — Lobby (connect, no events yet except connection)
        await service.TickOnceAsync();
        Assert.Empty(collector.ChampSelectStarted);

        // Tick 2 — ChampSelect entered → pre-game should fire
        await service.TickOnceAsync();
        Assert.Single(collector.ChampSelectStarted);
        Assert.Equal(420, collector.ChampSelectStarted[0].QueueId);
        Assert.Empty(collector.GameEnded);

        // Tick 3 — InProgress entered → GameStarted fires (collector starts), and
        // since the (fake) live client data API is available, "confirmed in-game"
        // fires the same tick. In a real game the live API stays down through the
        // loading screen, deferring this — see the dedicated loading-screen test.
        await service.TickOnceAsync();
        Assert.Single(collector.GameStarted);
        Assert.Single(collector.GameInProgress);
        Assert.Empty(collector.GameEnded);

        // Tick 4 — still InProgress → no re-fire.
        await service.TickOnceAsync();
        Assert.Single(collector.GameInProgress);
        Assert.Empty(collector.GameEnded);

        // Tick 5 — EndOfGame entered → post-game fires exactly once
        await service.TickOnceAsync();
        var ended = Assert.Single(collector.GameEnded);
        Assert.Equal(5001, ended.Stats.GameId);
        Assert.Equal("Jinx", ended.Stats.ChampionName);

        // Tick 6 — back to Lobby → no second GameEnded, in-game stayed single
        await service.TickOnceAsync();
        Assert.Single(collector.GameEnded);
        Assert.Single(collector.GameInProgress);
    }

    [Fact]
    public async Task TickOnceAsync_KeepsPreGameUp_ThroughLoadingScreen_UntilLiveDataReady()
    {
        // The LCU reports InProgress all through the loading screen. The pre-game
        // page (matchup intel + objective prompt fields) must stay up until the
        // live client data API actually responds — i.e. the player is past loading.
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var liveApi = new FakeLiveEventApi { Available = false }; // still loading
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420, // ranked → gated on live data
            Phases = new Queue<GamePhase>([
                GamePhase.ChampSelect,
                GamePhase.InProgress,  // loading screen begins (live API down)
                GamePhase.InProgress,  // still loading
                GamePhase.InProgress,  // now in game (live API comes up below)
                GamePhase.InProgress,  // must NOT re-fire
            ]),
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            new FakeGameEndCaptureService(), new FakeMatchHistoryReconciliationService(), liveApi);

        await service.TickOnceAsync(); // ChampSelect
        Assert.Empty(collector.GameInProgress);

        await service.TickOnceAsync(); // InProgress, loading
        Assert.Single(collector.GameStarted);   // collector starts immediately
        Assert.Empty(collector.GameInProgress);  // but page stays up — still loading

        await service.TickOnceAsync(); // InProgress, still loading
        Assert.Empty(collector.GameInProgress);

        // Player finishes loading → live client data API comes up.
        liveApi.Available = true;
        await service.TickOnceAsync(); // InProgress, now in game → teardown fires
        Assert.Single(collector.GameInProgress);

        await service.TickOnceAsync(); // InProgress → no re-fire
        Assert.Single(collector.GameInProgress);
        Assert.Single(collector.GameStarted);
    }

    [Fact]
    public async Task TickOnceAsync_CasualGame_ClosesPreGameOnInProgress_WithoutWaitingForLiveData()
    {
        // Casual games skip the live-event collector, so they aren't gated on the
        // live API — the pre-game page closes as soon as InProgress is observed.
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var liveApi = new FakeLiveEventApi { Available = false }; // never comes up in this test
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 430, // Normal Blind → casual
            Phases = new Queue<GamePhase>([
                GamePhase.ChampSelect,
                GamePhase.InProgress,
                GamePhase.InProgress,
            ]),
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            new FakeGameEndCaptureService(), new FakeMatchHistoryReconciliationService(), liveApi);

        await service.TickOnceAsync(); // ChampSelect (sets casual flag)
        await service.TickOnceAsync(); // InProgress → fires immediately (casual)
        Assert.Single(collector.GameInProgress);

        await service.TickOnceAsync(); // InProgress → no re-fire
        Assert.Single(collector.GameInProgress);
    }

    [Fact]
    public async Task TickOnceAsync_PostGameFiresOnce_NotOnEveryPostGameTick()
    {
        // Post-game page must appear exactly once, not re-trigger on each poll
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([
                GamePhase.InProgress,
                GamePhase.WaitingForStats,
                GamePhase.EndOfGame,
                GamePhase.EndOfGame,
            ]),
        };
        var captureService = new FakeGameEndCaptureService
        {
            Result = TestGameStatsFactory.Create(5002, champion: "Lux")
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            captureService, new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync(); // InProgress
        await service.TickOnceAsync(); // WaitingForStats → post-game fires
        await service.TickOnceAsync(); // EndOfGame (still post-game) → no second fire
        await service.TickOnceAsync(); // EndOfGame again → still no second fire

        Assert.Single(collector.GameEnded);
    }

    [Fact]
    public async Task TickOnceAsync_MidGameDisconnect_SetsReconcilePendingSoPostGameFiresOnReconnect()
    {
        // FIX 2: if the LCU drops while a ranked game is in progress, ReconcilePending
        // must be set so the post-game review fires when the client reconnects.
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var liveApi = new FakeLiveEventApi { Available = true };
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420, // ranked
            Phases = new Queue<GamePhase>([GamePhase.InProgress]),
        };
        var candidate = new MissedGameCandidate(8001, 1_710_000_000, TestGameStatsFactory.Create(8001));
        var reconciliationService = new FakeMatchHistoryReconciliationService { Result = [candidate] };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            new FakeGameEndCaptureService(), reconciliationService, liveApi);

        // Tick 1 — InProgress, confirmed in-game.
        await service.TickOnceAsync();
        Assert.Single(collector.GameInProgress);

        // LCU drops mid-game.
        lcuClient.ThrowOnNextPhase = true;
        await service.TickOnceAsync();
        Assert.Contains(collector.ConnectionChanges, m => !m.IsConnected);

        // Reconnect → idle Lobby ticks; reconcile must fire because ReconcilePending was set.
        lcuClient.ThrowOnNextPhase = false;
        lcuClient.IsConnected = true;
        lcuClient.Phases = new Queue<GamePhase>([GamePhase.Lobby, GamePhase.Lobby]);
        await service.TickOnceAsync();
        await service.TickOnceAsync();

        // Reconcile fires on the idle ticks because ReconcilePending was set by the
        // mid-game disconnect; the missed game (8001) must surface for review.
        Assert.NotEmpty(collector.MissedGamesDetected);
        Assert.Contains(collector.MissedGamesDetected, m => m.Games.Any(g => g.GameId == 8001));
    }

    [Fact]
    public async Task TickOnceAsync_ReconnectPhase_DoesNotFireSecondGameStarted()
    {
        // FIX 3: InProgress → Reconnect → InProgress must NOT re-fire GameStarted
        // (which would restart the event collector and trip the restart race).
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420,
            Phases = new Queue<GamePhase>([
                GamePhase.InProgress,
                GamePhase.Reconnect,
                GamePhase.InProgress,
                GamePhase.InProgress,
            ]),
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            new FakeGameEndCaptureService(), new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync(); // InProgress → GameStarted fires once
        Assert.Single(collector.GameStarted);
        await service.TickOnceAsync(); // Reconnect — nothing fires
        Assert.Single(collector.GameStarted);
        Assert.Empty(collector.ChampSelectCancelled);
        await service.TickOnceAsync(); // back to InProgress — NO second GameStarted
        Assert.Single(collector.GameStarted);
        await service.TickOnceAsync(); // still InProgress
        Assert.Single(collector.GameStarted);
    }

    [Fact]
    public async Task TickOnceAsync_ReconnectAfterChampSelect_DoesNotFireChampSelectCancelled()
    {
        // FIX 3: ChampSelect → Reconnect must NOT fire ChampSelectCancelled
        // (Reconnect means the player is in-game, not that select was cancelled).
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            QueueId = 420,
            Phases = new Queue<GamePhase>([
                GamePhase.Lobby,        // connected, idle
                GamePhase.ChampSelect,
                GamePhase.Reconnect,
                GamePhase.InProgress,
            ]),
        };

        var service = CreateService(credentialDiscovery, lcuClient, messenger,
            new FakeGameEndCaptureService(), new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync(); // Lobby — establishes connection
        await service.TickOnceAsync(); // ChampSelect
        Assert.Single(collector.ChampSelectStarted);
        await service.TickOnceAsync(); // Reconnect — must NOT cancel champ select
        Assert.Empty(collector.ChampSelectCancelled);
        await service.TickOnceAsync(); // InProgress — game in progress, no spurious cancel
        Assert.Empty(collector.ChampSelectCancelled);
        Assert.Single(collector.GameStarted);
    }

    [Fact]
    public async Task TickOnceAsync_ReportsQueuePhases_EveryTickTheyHold()
    {
        // v3.7 (hard stop): Matchmaking and ReadyCheck are reported on EVERY tick,
        // not just the transition, so a re-queue right after an enforced cancel is
        // caught again. Lobby reports nothing.
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var credentialDiscovery = new FakeCredentialDiscovery(new LcuCredentials { Port = 2999, Password = "pw" });
        var lcuClient = new FakeLcuClient
        {
            IsConnected = true,
            Phases = new Queue<GamePhase>([GamePhase.Matchmaking, GamePhase.Matchmaking, GamePhase.ReadyCheck, GamePhase.Lobby]),
        };

        var service = CreateService(
            credentialDiscovery,
            lcuClient,
            messenger,
            new FakeGameEndCaptureService(),
            new FakeMatchHistoryReconciliationService());

        await service.TickOnceAsync();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        await service.TickOnceAsync();

        Assert.Equal(3, collector.QueueDetected.Count);
        Assert.Equal(GamePhase.Matchmaking, collector.QueueDetected[0].Phase);
        Assert.Equal(GamePhase.Matchmaking, collector.QueueDetected[1].Phase);
        Assert.Equal(GamePhase.ReadyCheck, collector.QueueDetected[2].Phase);
        // The monitor never cancels on its own — that is the sidecar's call.
        Assert.Equal(0, lcuClient.CancelMatchmakingCalls);
        Assert.Empty(collector.ChampSelectStarted);
        Assert.Empty(collector.GameStarted);
    }

    [Fact]
    public void ParsePhase_MapsMatchmaking()
    {
        Assert.Equal(GamePhase.Matchmaking, GamePhaseExtensions.ParsePhase("Matchmaking"));
        Assert.Equal(GamePhase.ReadyCheck, GamePhaseExtensions.ParsePhase("ReadyCheck"));
        Assert.Equal(GamePhase.None, GamePhaseExtensions.ParsePhase("SomethingNew"));
    }

    [Fact]
    public async Task RecordingContextReplaysExactLiveIdentityAndOnlyConfirmsAnActualEndPhase()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 0, CurrentGameId = 9876,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart, GamePhase.InProgress,
                GamePhase.Reconnect, GamePhase.WaitingForStats, GamePhase.Lobby]) };
        var live = new FakeLiveEventApi { Available = true, GameSeconds = 123.5 };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), live);
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        Assert.Null(service.CurrentRecordingContext.GameId);
        Assert.Equal("ChampSelect", service.CurrentRecordingContext.Phase);
        Assert.Null(service.CurrentRecordingContext.QueueId);
        await service.TickOnceAsync();
        Assert.Equal(9876, service.CurrentRecordingContext.GameId);
        Assert.True(service.CurrentRecordingContext.IsGameInProgress);
        Assert.Equal(123.5, service.CurrentRecordingContext.GameTimeSeconds);
        Assert.NotNull(service.CurrentRecordingContext.ObservedAt);
        Assert.Equal("GameStart", service.CurrentRecordingContext.Phase);
        Assert.Equal(0, service.CurrentRecordingContext.QueueId);
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        Assert.Equal(9876, service.CurrentRecordingContext.GameId);
        Assert.Null(service.CurrentRecordingContext.LastEndedGameId);
        var finalClockReceipt = service.CurrentRecordingContext.ObservedAt;
        await service.TickOnceAsync();
        Assert.False(service.CurrentRecordingContext.IsGameInProgress);
        Assert.Null(service.CurrentRecordingContext.GameId);
        Assert.Equal(9876, service.CurrentRecordingContext.LastEndedGameId);
        Assert.Equal("WaitingForStats", service.CurrentRecordingContext.Phase);
        Assert.Null(service.CurrentRecordingContext.QueueId);
        Assert.Equal(123.5, service.CurrentRecordingContext.LastEndedGameTimeSeconds);
        Assert.Equal(finalClockReceipt, service.CurrentRecordingContext.LastEndedObservedAt);
        var confirmedAt = service.CurrentRecordingContext.LastEndedConfirmedAt;
        Assert.NotNull(confirmedAt);
        Assert.True(confirmedAt >= finalClockReceipt);
        await service.TickOnceAsync();
        Assert.Null(service.CurrentRecordingContext.GameId);
        Assert.Equal(9876, service.CurrentRecordingContext.LastEndedGameId);
        Assert.Equal(123.5, service.ObserveRecordingContext().LastEndedGameTimeSeconds);
        Assert.Equal(finalClockReceipt, service.CurrentRecordingContext.LastEndedObservedAt);
        Assert.Equal(confirmedAt, service.CurrentRecordingContext.LastEndedConfirmedAt);
    }

    [Fact]
    public async Task RecordingContextCanIdentifyLoadingGameWithoutLiveClockAndDoesNotTreatDisconnectAsCompletion()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 0, CurrentGameId = 4321,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart]) };
        var live = new FakeLiveEventApi { ThrowGameStats = true };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), live);
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        Assert.Equal(4321, service.CurrentRecordingContext.GameId);
        Assert.Null(service.CurrentRecordingContext.GameTimeSeconds);
        lcu.ThrowOnNextPhase = true;
        await service.TickOnceAsync();
        Assert.Null(service.CurrentRecordingContext.GameId);
        Assert.False(service.CurrentRecordingContext.IsGameInProgress);
        Assert.Null(service.CurrentRecordingContext.Phase);
        Assert.Null(service.CurrentRecordingContext.QueueId);
        Assert.Null(service.CurrentRecordingContext.LastEndedGameId);
        Assert.Null(service.CurrentRecordingContext.LastEndedGameTimeSeconds);
        Assert.Null(service.CurrentRecordingContext.LastEndedObservedAt);
    }

    [Theory]
    [InlineData(420, 420)]
    [InlineData(440, 440)]
    [InlineData(-1, null)]
    public async Task RecordingContextReportsCurrentSessionQueueAndNeverKeepsAPriorQueue(int queueId, int? expected)
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 420, CurrentGameId = 4321,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart, GamePhase.InProgress, GamePhase.Reconnect]) };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), new() { GameSeconds = 12 });
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        Assert.Equal(420, service.CurrentRecordingContext.QueueId);
        lcu.QueueId = queueId;
        await service.TickOnceAsync();
        Assert.Equal(expected, service.CurrentRecordingContext.QueueId);
        Assert.Equal("InProgress", service.CurrentRecordingContext.Phase);
        lcu.CurrentGameId = 0;
        await service.TickOnceAsync();
        Assert.Null(service.CurrentRecordingContext.GameId);
        Assert.Null(service.CurrentRecordingContext.QueueId);
        Assert.Equal("Reconnect", service.CurrentRecordingContext.Phase);
    }

    [Fact]
    public async Task RecordingContextNeverSubstitutesAnotherMatchOrAnInvalidClock()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 0, CurrentGameId = 4321,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart, GamePhase.InProgress, GamePhase.EndOfGame]) };
        var live = new FakeLiveEventApi { GameSeconds = -1 };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), live);
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        Assert.Equal(4321, service.CurrentRecordingContext.GameId);
        Assert.Null(service.CurrentRecordingContext.GameTimeSeconds);
        lcu.CurrentGameId = 0;
        await service.TickOnceAsync();
        Assert.True(service.CurrentRecordingContext.IsGameInProgress);
        Assert.Null(service.CurrentRecordingContext.GameId);
        lcu.CurrentGameId = 9999;
        await service.TickOnceAsync();
        Assert.Null(service.CurrentRecordingContext.LastEndedGameId);
    }

    [Fact]
    public async Task EndedRecordingClockKeepsOriginalReceiptWhenLiveClockStopsResponding()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 0, CurrentGameId = 4321,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart, GamePhase.InProgress, GamePhase.EndOfGame]) };
        var live = new FakeLiveEventApi { GameSeconds = 1800 };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), live);
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        var receipt = service.CurrentRecordingContext.ObservedAt;
        live.ThrowGameStats = true;
        await service.TickOnceAsync();
        Assert.Null(service.CurrentRecordingContext.GameTimeSeconds);
        await service.TickOnceAsync();
        Assert.Equal(4321, service.CurrentRecordingContext.LastEndedGameId);
        Assert.Equal(1800, service.CurrentRecordingContext.LastEndedGameTimeSeconds);
        Assert.Equal(receipt, service.CurrentRecordingContext.LastEndedObservedAt);
    }

    [Fact]
    public async Task EndedRecordingClockNeverBorrowsAClockFromAnotherMatch()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 0, CurrentGameId = 4321,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart, GamePhase.InProgress, GamePhase.EndOfGame]) };
        var live = new FakeLiveEventApi { GameSeconds = 1800 };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), live);
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        lcu.CurrentGameId = 9876;
        live.ThrowGameStats = true;
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        Assert.Equal(9876, service.CurrentRecordingContext.LastEndedGameId);
        Assert.Null(service.CurrentRecordingContext.LastEndedGameTimeSeconds);
        Assert.Null(service.CurrentRecordingContext.LastEndedObservedAt);
    }

    [Fact]
    public async Task RecordingContextDoesNotAddGameRequestsWithoutAnActiveObserver()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 0, CurrentGameId = 1234,
            Phases = new([GamePhase.ChampSelect, GamePhase.GameStart, GamePhase.InProgress]) };
        var live = new FakeLiveEventApi { Available = true, GameSeconds = 12 };
        using var service = CreateService(new(new LcuCredentials { Port = 2999, Password = "pw" }),
            lcu, new StrongReferenceMessenger(), new(), new(), live);
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        await service.TickOnceAsync();
        Assert.Equal(0, lcu.CurrentGameIdCalls);
        Assert.Equal(0, live.GameStatsCalls);
        service.ObserveRecordingContext();
        await service.TickOnceAsync();
        Assert.Equal(1, lcu.CurrentGameIdCalls);
        Assert.Equal(1, live.GameStatsCalls);
        Assert.Equal(1234, service.CurrentRecordingContext.GameId);
    }

    [Fact]
    public async Task AMatchLeftWithoutAPostGamePhase_ReportsItsEndAndLengthOnceMatchHistoryListsIt()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 420, CurrentGameId = 8900,
            Phases = new([GamePhase.ChampSelect, GamePhase.InProgress]) };
        var live = new FakeLiveEventApi { Available = true, GameSeconds = 1800 };
        var history = new FakeMatchHistoryReconciliationService(); // does not list the match yet
        using var service = CreateService(new(Credentials), lcu, messenger, new(), history, live);
        var clock = DateTime.UtcNow;
        service.UtcNow = () => clock;
        await ObservedTickAsync(service);
        await ObservedTickAsync(service);
        var lastReading = service.CurrentRecordingContext.ObservedAt;

        // League closes and the client goes straight to its home screen: no end phase, no capture.
        live.Available = false;
        live.ThrowGameStats = live.ThrowEvents = true;
        lcu.CurrentGameId = 0;
        lcu.Phases = new([GamePhase.None]);
        await ObservedTickAsync(service);
        Assert.Null(service.CurrentRecordingContext.LastEndedGameId);

        history.Result = [new MissedGameCandidate(8900, 1_710_000_000, TestGameStatsFactory.Create(8900, durationSeconds: 1803))];
        clock = clock.AddMinutes(1);
        await ObservedTickAsync(service);
        Assert.True(Assert.Single(collector.GameEnded).IsRecovered);
        var context = service.CurrentRecordingContext;
        Assert.False(context.IsGameInProgress);
        Assert.Equal(8900, context.LastEndedGameId);
        Assert.Equal(1803, context.LastEndedGameLengthSeconds);
        // The last clock reading keeps its real age, so it is never taken for a fresh one.
        Assert.Equal(1800, context.LastEndedGameTimeSeconds);
        Assert.Equal(lastReading, context.LastEndedObservedAt);
    }

    [Fact]
    public async Task EndOfGameStats_BringTheMatchLength_WithoutMakingTheLastClockLookFresh()
    {
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 420 };
        var live = new FakeLiveEventApi { Available = true, GameSeconds = 1800 };
        var capture = new FakeGameEndCaptureService();
        using var service = CreateService(new(Credentials), lcu, new StrongReferenceMessenger(), capture, new(), live);
        service.CaptureInlineWait = TimeSpan.FromMilliseconds(50);
        // Two matches in a row: the second never starts out with the length of the first.
        foreach (var (gameId, length) in new[] { (8910L, 1803), (8911L, 1795) })
        {
            var stats = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            capture.Gate = stats.Task;
            capture.Result = TestGameStatsFactory.Create(gameId, durationSeconds: length);
            lcu.CurrentGameId = gameId;
            lcu.Phases = new([GamePhase.ChampSelect, GamePhase.InProgress, GamePhase.WaitingForStats, GamePhase.EndOfGame]);
            await ObservedTickAsync(service);
            await ObservedTickAsync(service);
            await ObservedTickAsync(service); // the end phase names the match before its stats are there
            var ended = service.CurrentRecordingContext;
            Assert.Equal(gameId, ended.LastEndedGameId);
            Assert.Equal(1800, ended.LastEndedGameTimeSeconds);
            Assert.Null(ended.LastEndedGameLengthSeconds);

            stats.SetResult();
            await service.PendingCapture!;
            await ObservedTickAsync(service);
            var context = service.CurrentRecordingContext;
            Assert.Equal(gameId, context.LastEndedGameId);
            Assert.Equal(length, context.LastEndedGameLengthSeconds);
            Assert.Equal(ended.LastEndedObservedAt, context.LastEndedObservedAt);
            Assert.Equal(ended.LastEndedConfirmedAt, context.LastEndedConfirmedAt);
        }
    }

    [Fact]
    public async Task AnOlderMatchRecoveredLate_NeverReplacesTheEndOfANewerOne()
    {
        var messenger = new StrongReferenceMessenger();
        var collector = new MonitorMessageCollector(messenger);
        var lcu = new FakeLcuClient { IsConnected = true, QueueId = 420, CurrentGameId = 8920,
            Phases = new([GamePhase.ChampSelect, GamePhase.InProgress]) };
        var live = new FakeLiveEventApi { Available = true, GameSeconds = 1900 };
        var capture = new FakeGameEndCaptureService(); // the first match's stats never arrive...
        var history = new FakeMatchHistoryReconciliationService(); // ...and match history lags
        using var service = CreateService(new(Credentials), lcu, messenger, capture, history, live);
        var clock = DateTime.UtcNow;
        service.UtcNow = () => clock;
        async Task PlayToTheLobbyAsync()
        {
            foreach (var phases in new GamePhase[][] { [GamePhase.ChampSelect, GamePhase.InProgress], [GamePhase.EndOfGame, GamePhase.Lobby] })
            {
                lcu.Phases = new(phases);
                foreach (var _ in phases) await ObservedTickAsync(service);
            }
        }
        await PlayToTheLobbyAsync();
        Assert.Equal(8920, Assert.Single(collector.CaptureDeferred).GameId);

        lcu.CurrentGameId = 8930;
        live.GameSeconds = 1500;
        capture.Result = TestGameStatsFactory.Create(8930, durationSeconds: 1502);
        await PlayToTheLobbyAsync();
        Assert.Equal(1502, service.CurrentRecordingContext.LastEndedGameLengthSeconds);

        history.Result = [new MissedGameCandidate(8920, 1_710_000_000, TestGameStatsFactory.Create(8920, durationSeconds: 1902))];
        clock = clock.AddMinutes(10);
        await ObservedTickAsync(service);
        Assert.Equal([8930L, 8920L], collector.GameEnded.Select(m => m.Stats.GameId));
        Assert.Equal(8930, service.CurrentRecordingContext.LastEndedGameId);
        Assert.Equal(1502, service.CurrentRecordingContext.LastEndedGameLengthSeconds);
        Assert.Equal(1500, service.CurrentRecordingContext.LastEndedGameTimeSeconds);
    }

    /// <summary>One tick while a recorder asks for the match clock, as its host does all the time.</summary>
    private static Task ObservedTickAsync(GameMonitorService service)
    {
        service.ObserveRecordingContext();
        return service.TickOnceAsync();
    }

    private static GameMonitorService CreateService(
        FakeCredentialDiscovery credentialDiscovery,
        FakeLcuClient lcuClient,
        IMessenger messenger,
        FakeGameEndCaptureService gameEndCaptureService,
        FakeMatchHistoryReconciliationService reconciliationService,
        FakeLiveEventApi? liveEventApi = null)
    {
        return new GameMonitorService(
            credentialDiscovery,
            lcuClient,
            liveEventApi ?? new FakeLiveEventApi { Available = true },
            gameEndCaptureService,
            reconciliationService,
            messenger,
            NullLogger<GameMonitorService>.Instance);
    }

    private sealed class MonitorMessageCollector
    {
        public MonitorMessageCollector(IMessenger messenger)
        {
            messenger.Register<LcuConnectionChangedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).ConnectionChanges.Add(message));
            messenger.Register<ChampSelectStartedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).ChampSelectStarted.Add(message));
            messenger.Register<ChampSelectCancelledMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).ChampSelectCancelled.Add(message));
            messenger.Register<GameStartedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).GameStarted.Add(message));
            messenger.Register<GameInProgressMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).GameInProgress.Add(message));
            messenger.Register<GameEndedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).GameEnded.Add(message));
            messenger.Register<MissedReviewsDetectedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).MissedGamesDetected.Add(message));
            messenger.Register<QueueDetectedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).QueueDetected.Add(message));
            messenger.Register<GameCaptureDeferredMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).CaptureDeferred.Add(message));
            messenger.Register<GameEndObservedMessage>(this, static (recipient, message) => ((MonitorMessageCollector)recipient).GameEndObserved.Add(message));
        }

        public List<LcuConnectionChangedMessage> ConnectionChanges { get; } = [];

        public List<ChampSelectStartedMessage> ChampSelectStarted { get; } = [];

        public List<ChampSelectCancelledMessage> ChampSelectCancelled { get; } = [];

        public List<GameStartedMessage> GameStarted { get; } = [];

        public List<GameInProgressMessage> GameInProgress { get; } = [];

        public List<GameEndedMessage> GameEnded { get; } = [];

        public List<MissedReviewsDetectedMessage> MissedGamesDetected { get; } = [];

        public List<QueueDetectedMessage> QueueDetected { get; } = [];

        public List<GameCaptureDeferredMessage> CaptureDeferred { get; } = [];

        public List<GameEndObservedMessage> GameEndObserved { get; } = [];
    }

    private sealed class FakeCredentialDiscovery : ILcuCredentialDiscovery
    {
        private readonly LcuCredentials? _credentials;

        public FakeCredentialDiscovery(LcuCredentials? credentials = null)
        {
            _credentials = credentials;
        }

        public int FindCredentialsCalls { get; private set; }

        public LcuCredentials? FindCredentials()
        {
            FindCredentialsCalls++;
            return _credentials;
        }

        public LcuCredentials? FindFromProcess() => _credentials;

        public LcuCredentials? FindFromLockfile() => _credentials;
    }

    private sealed class FakeLcuClient : ILcuClient
    {
        public long CurrentGameId { get; set; }
        public int CurrentGameIdCalls { get; private set; }
        public Task<long> GetCurrentGameIdAsync(CancellationToken ct = default)
        { CurrentGameIdCalls++; return Task.FromResult(CurrentGameId); }
        public Task<LcuGameSession> GetCurrentGameSessionAsync(CancellationToken ct = default)
        { CurrentGameIdCalls++; return Task.FromResult(new LcuGameSession(CurrentGameId, QueueId)); }
        public Queue<GamePhase> Phases { get; set; } = new();

        public bool IsConnected { get; set; }

        public int QueueId { get; set; }

        /// <summary>When true, GetGameflowPhaseAsync throws to simulate a lost connection.</summary>
        public bool ThrowOnNextPhase { get; set; }

        public void Configure(LcuCredentials credentials)
        {
        }

        public Task<bool> IsConnectedAsync(CancellationToken ct = default) => Task.FromResult(IsConnected);

        public Task<System.Text.Json.JsonElement?> GetCurrentSummonerAsync(CancellationToken ct = default) =>
            Task.FromResult<System.Text.Json.JsonElement?>(null);

        public Task<GamePhase> GetGameflowPhaseAsync(CancellationToken ct = default)
        {
            if (ThrowOnNextPhase)
                throw new HttpRequestException("Simulated LCU connection loss");

            if (Phases.Count == 0)
                return Task.FromResult(GamePhase.None);

            var phase = Phases.Count > 1 ? Phases.Dequeue() : Phases.Peek();
            return Task.FromResult(phase);
        }

        /// <summary>The EOG endpoint's answers in order: a payload, or an exception it throws; null once used up.</summary>
        public Queue<object> EndOfGameAnswers { get; } = new();

        public Task<System.Text.Json.JsonElement?> GetEndOfGameStatsAsync(CancellationToken ct = default) =>
            EndOfGameAnswers.TryDequeue(out var answer)
                ? answer is Exception error
                    ? Task.FromException<System.Text.Json.JsonElement?>(error)
                    : Task.FromResult<System.Text.Json.JsonElement?>((System.Text.Json.JsonElement)answer)
                : Task.FromResult<System.Text.Json.JsonElement?>(null);

        public int CancelMatchmakingCalls { get; private set; }

        public Task<bool> CancelMatchmakingAsync(CancellationToken ct = default)
        {
            CancelMatchmakingCalls++;
            return Task.FromResult(true);
        }


        public Task<int> GetLobbyQueueIdAsync(CancellationToken ct = default) => Task.FromResult(QueueId);

        public Task<List<System.Text.Json.JsonElement>> GetMatchHistoryAsync(int begin = 0, int count = 5, CancellationToken ct = default) =>
            Task.FromResult<List<System.Text.Json.JsonElement>>([]);

        public Task<System.Text.Json.JsonElement?> GetMatchDetailsAsync(long gameId, CancellationToken ct = default) =>
            Task.FromResult<System.Text.Json.JsonElement?>(null);

        public Task<string?> GetChampionNameAsync(int championId, CancellationToken ct = default) => Task.FromResult<string?>(null);

        public Task<System.Text.Json.JsonElement?> GetRankedStatsAsync(CancellationToken ct = default) =>
            Task.FromResult<System.Text.Json.JsonElement?>(null);

        public Task<(string MyChampion, string EnemyLaner, string MyPosition)> GetChampSelectInfoAsync(CancellationToken ct = default) =>
            Task.FromResult(("", "", ""));

        /// <summary>v2.18 (F5): when true, the NEXT snapshot call throws (then
        /// auto-clears), simulating the LCU not being ready the instant champ
        /// select opens. Lets tests exercise the champ-select re-fire recovery.</summary>
        public bool ThrowOnNextSnapshot { get; set; }

        public Task<ChampSelectSnapshot> GetChampSelectSnapshotAsync(CancellationToken ct = default)
        {
            if (ThrowOnNextSnapshot)
            {
                ThrowOnNextSnapshot = false;
                throw new HttpRequestException("Simulated LCU not-ready at champ-select open");
            }
            return Task.FromResult(new ChampSelectSnapshot("", "", "", new Dictionary<string, string>()));
        }
    }

    private sealed class FakeLiveEventApi : ILiveEventApi
    {
        /// <summary>The kill feed the game serves (/eventdata); ThrowEvents simulates a closed game.</summary>
        public List<System.Text.Json.JsonElement> Events { get; set; } = [];
        public bool ThrowEvents { get; set; }
        public int EventFetches;
        public double? GameSeconds { get; set; }
        public bool ThrowGameStats { get; set; }
        public int GameStatsCalls { get; private set; }
        public Task<System.Text.Json.JsonElement?> FetchGameStatsAsync(CancellationToken ct = default)
        {
            GameStatsCalls++;
            return ThrowGameStats ? Task.FromException<System.Text.Json.JsonElement?>(new HttpRequestException("Loading"))
                : Task.FromResult<System.Text.Json.JsonElement?>(GameSeconds.HasValue
                    ? System.Text.Json.JsonSerializer.SerializeToElement(new { gameTime = GameSeconds.Value }) : null);
        }
        /// <summary>Drives IsAvailableAsync — simulates the live client data API
        /// being up (player past the loading screen) or not (still loading).</summary>
        public bool Available { get; set; }

        public Task<string?> GetActivePlayerNameAsync(CancellationToken ct = default) => Task.FromResult<string?>("Tester");

        public Task<bool> IsAvailableAsync(CancellationToken ct = default) => Task.FromResult(Available);

        public Task<List<System.Text.Json.JsonElement>?> FetchEventsAsync(CancellationToken ct = default)
        {
            Interlocked.Increment(ref EventFetches);
            return ThrowEvents
                ? Task.FromException<List<System.Text.Json.JsonElement>?>(new HttpRequestException("Game closed"))
                : Task.FromResult<List<System.Text.Json.JsonElement>?>([.. Events]);
        }
    }

    private sealed class FakeGameEndCaptureService : IGameEndCaptureService
    {
        public GameStats? Result { get; set; }

        /// <summary>When set, the capture answers only once this completes (a slow EOG endpoint).</summary>
        public Task? Gate { get; set; }

        /// <summary>When set, the capture fails with this (e.g. a 5xx from the EOG endpoint).</summary>
        public Exception? Throw { get; set; }

        public int Calls { get; private set; }

        public IReadOnlyList<GameEvent> LastEvents { get; private set; } = [];

        public async Task<GameStats?> CaptureAsync(IReadOnlyList<GameEvent> liveEvents, LiveRoster? roster, CancellationToken cancellationToken = default)
        {
            Calls++;
            LastEvents = liveEvents;
            if (Gate is not null) await Gate.WaitAsync(cancellationToken);
            if (Throw is not null) throw Throw;
            // As the real capture does: the stats carry the live timeline it was handed.
            if (Result is not null) Result.LiveEvents = [.. liveEvents];
            return Result;
        }
    }

    private sealed class FakeMatchHistoryReconciliationService : IMatchHistoryReconciliationService
    {
        public IReadOnlyList<MissedGameCandidate> Result { get; set; } = [];

        public int Calls { get; private set; }

        public Task<IReadOnlyList<MissedGameCandidate>> FindMissedGamesAsync(
            Func<long, bool>? checkGameSaved,
            CancellationToken cancellationToken = default)
        {
            Calls++;
            return Task.FromResult(Result);
        }
    }
}
