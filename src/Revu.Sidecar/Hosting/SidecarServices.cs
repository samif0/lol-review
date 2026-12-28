#nullable enable

using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
using CommunityToolkit.Mvvm.Messaging;
using Revu.Core.Data;
using Revu.Core.Data.Repositories;
using Revu.Core.Lcu;
using Revu.Core.Services;

namespace Revu.Sidecar;

public static class SidecarServices
{
    public static IServiceCollection AddSidecarServices(this IServiceCollection services, bool isolatedHostTest)
    {
        // Read queries use the physically read-only database graph.
        services.AddSingleton<IDbConnectionFactory, ReadOnlySqliteConnectionFactory>();
        services.AddSingleton<StorageStartupHealth>();

        services.AddSingleton<IProtectedSecretStore, ProtectedSecretStore>();
        // The sidecar's only ConfigService: WriteServices receives this same instance, so
        // a save is visible to every read-side builder at once.
        services.AddSingleton<IConfigService, ConfigService>();
        services.AddSingleton<IBackupService, BackupService>();

        services.AddSingleton<GameRepository>();
        services.AddSingleton<IGameHistoryQuery>(sp => sp.GetRequiredService<GameRepository>());
        services.AddSingleton<IGameRepository>(sp => sp.GetRequiredService<GameRepository>());
        services.AddSingleton<IObjectivesRepository, ObjectivesRepository>();
        services.AddSingleton<IPromptsRepository, PromptsRepository>();
        services.AddSingleton<IDeathClassificationsRepository, DeathClassificationsRepository>();
        services.AddSingleton<IRulesRepository, RulesRepository>();
        services.AddSingleton<IHardStopsRepository, HardStopsRepository>();
        services.AddSingleton<IVodRepository, VodRepository>();
        // 3.14: narrations for the VOD snapshot (read-only graph; tolerates a missing table).
        services.AddSingleton<IClipNarrationRepository, ClipNarrationRepository>();
        services.AddSingleton<ISessionLogRepository, SessionLogRepository>();
        services.AddSingleton<ICoachingStintsRepository, CoachingStintsRepository>();
        services.AddSingleton<IEvidenceRepository, EvidenceRepository>();
        services.AddSingleton<IDerivedEventsRepository, DerivedEventsRepository>();
        services.AddSingleton<IGameEventsRepository, GameEventsRepository>();
        services.AddSingleton<IEventCorrectionsRepository, EventCorrectionsRepository>();
        services.AddSingleton<IMatchupNotesRepository, MatchupNotesRepository>();
        services.AddSingleton<IMatchupsRepository, MatchupsRepository>();
        services.AddSingleton<IReviewDraftRepository, ReviewDraftRepository>();
        services.AddSingleton<ITiltCheckRepository, TiltCheckRepository>();

        services.AddSingleton<IGameAnalyticsQuery>(sp => sp.GetRequiredService<GameRepository>());

        services.AddSingleton<IConceptTagRepository, ConceptTagRepository>();

        // Page snapshots share the read graph.
        services.AddSingleton<DashboardSnapshotBuilder>();
        services.AddSingleton<VodSnapshotBuilder>();
        services.AddSingleton<GamesSnapshotBuilder>();
        services.AddSingleton<ObjectivesSnapshotBuilder>();
        services.AddSingleton<ObjectiveGamesSnapshotBuilder>();
        services.AddSingleton<ObjectiveNotesSnapshotBuilder>();
        services.AddSingleton<ObjectiveEditSnapshotBuilder>();
        services.AddSingleton<ReviewSnapshotBuilder>();
        services.AddSingleton<RulesSnapshotBuilder>();
        services.AddSingleton<TiltCheckSnapshotBuilder>();
        services.AddSingleton<MatchupsSnapshotBuilder>();
        services.AddSingleton<PatternsSnapshotBuilder>();
        services.AddSingleton(sp => new PatternNudgeReader(
            sp.GetRequiredService<IEvidenceRepository>(),
            sp.GetRequiredService<LcuLiveState>(),
            sp.GetRequiredService<ILogger<PatternNudgeReader>>()));
        services.AddSingleton<ConfigSnapshotBuilder>();
        services.AddSingleton<IClipService, ClipService>();
        services.AddSingleton<SettingsStatusSnapshotBuilder>();
        services.AddSingleton<UpdateService>();
        services.AddSingleton<IReviewExportService, ReviewExportService>();

        // Mutations resolve through a separate write-capable service provider.
        services.AddSingleton<WriteServices>();
        services.AddSingleton(sp => new RecordingRegistrationService(
            AppDataPaths.RecordingsDirectory,
            sp.GetRequiredService<WriteServices>().RecordingLinks,
            sp.GetRequiredService<WriteServices>().BackupGuard.EnsureBackedUpAsync,
            sp.GetRequiredService<ILogger<RecordingRegistrationService>>(),
            gameId =>
            {
                sp.GetRequiredService<SidecarEventHub>().Publish("vodLinked", new { gameId });
                sp.GetRequiredService<AiClipWorker>().OnRecordingSaved(gameId);
            }));
        services.AddSingleton(sp =>
        {
            var w = sp.GetRequiredService<WriteServices>();
            var live = sp.GetRequiredService<LcuLiveState>();
            return new RecordingStoragePruner(AppDataPaths.RecordingsDirectory, w.Config,
                sp.GetRequiredService<RecordingRegistrationService>(), w.RecordingLinks,
                () => sp.GetRequiredService<VodShareWorker>().SharingGameIds,
                // Disk-heavy deletes wait until no match is loading or playing.
                () => live.IsGameInProgress || live.IsInChampSelect,
                w.BackupGuard.EnsureBackedUpAsync, sp.GetRequiredService<ILogger<RecordingStoragePruner>>());
        });

        // 3.14 narrated clips: background sharing, automatic transcripts, and the remote
        // clip cleanup queue. Singletons over the WRITE graph; started by SidecarStartup only
        // when not isolated (an isolated host denies every route that would use them).
        services.AddSingleton(sp => new RemoteClipCleanupStore(
            AppDataPaths.RemoteClipCleanupPath,
            sp.GetRequiredService<WriteServices>().ClipUpload,
            sp.GetRequiredService<ILogger<RemoteClipCleanupStore>>()));
        services.AddSingleton(sp =>
        {
            var w = sp.GetRequiredService<WriteServices>();
            return new ClipShareWorker(w.Vod, w.ClipNarrations, w.Config, w.ClipUpload, w.ClipRetention,
                w.NarrationMixer, w.BackupGuard.EnsureBackedUpAsync, sp.GetRequiredService<SidecarEventHub>(),
                sp.GetRequiredService<SidecarBackgroundWork>(), sp.GetRequiredService<RemoteClipCleanupStore>(),
                sp.GetRequiredService<ILogger<ClipShareWorker>>());
        });
        // 4.2 full-game sharing: the local link store and the one-job-at-a-time worker. Started by
        // NarrationStartup only when not isolated (an isolated host denies its routes).
        services.AddSingleton(sp => new VodShareStore(
            AppDataPaths.VodSharesPath, sp.GetRequiredService<ILogger<VodShareStore>>()));
        services.AddSingleton(sp =>
        {
            var w = sp.GetRequiredService<WriteServices>();
            var snapshots = sp.GetRequiredService<VodSnapshotBuilder>();
            return new VodShareWorker(w.VodShare, w.ClipUpload, w.VodShareEncoder, w.NarrationMixer, w.Vod, w.Games,
                snapshots.BuildAsync, w.Config, sp.GetRequiredService<LcuLiveState>(), sp.GetRequiredService<VodShareStore>(),
                sp.GetRequiredService<RemoteClipCleanupStore>(), sp.GetRequiredService<SidecarEventHub>(),
                sp.GetRequiredService<SidecarBackgroundWork>(), sp.GetRequiredService<ILogger<VodShareWorker>>(), w.VodShareMemory);
        });
        services.AddSingleton(sp =>
        {
            var w = sp.GetRequiredService<WriteServices>();
            return new NarrationTranscriptionWorker(w.ClipNarrations, w.Vod, w.Config, w.Transcription,
                w.TranscriptChunker, w.NarrationMixer, w.ClipUpload, w.BackupGuard.EnsureBackedUpAsync,
                sp.GetRequiredService<SidecarEventHub>(), sp.GetRequiredService<SidecarBackgroundWork>(),
                sp.GetRequiredService<ILogger<NarrationTranscriptionWorker>>());
        });

        // AI clip finding: started by NarrationStartup only when not isolated.
        services.AddSingleton(sp => new AiClipStore(AppDataPaths.AiClipsPath, sp.GetRequiredService<ILogger<AiClipStore>>()));
        services.AddSingleton(sp => new AiClipSessionReader(
            sp.GetRequiredService<AiClipStore>(), sp.GetRequiredService<IGameHistoryQuery>(),
            sp.GetRequiredService<IVodRepository>(), sp.GetRequiredService<IObjectivesRepository>(),
            sp.GetRequiredService<ISessionLogRepository>(), sp.GetRequiredService<WriteServices>().Config,
            sp.GetRequiredService<LcuLiveState>(), sp.GetRequiredService<ILogger<AiClipSessionReader>>()));
        services.AddSingleton(sp =>
        {
            var w = sp.GetRequiredService<WriteServices>();
            var live = sp.GetRequiredService<LcuLiveState>();
            return new AiClipWorker(sp.GetRequiredService<AiClipStore>(), w.AiClips, w.AiClipFrames,
                new AiClipFinder(w.AiClips, sp.GetRequiredService<ILogger<AiClipFinder>>()),
                w.Games, w.Vod, w.Objectives, w.Evidence, w.ReviewDrafts, sp.GetRequiredService<IGameEventsRepository>(),
                w.Clips, w.Config, w.BackupGuard.EnsureBackedUpAsync, () => live.IsGameInProgress || live.IsInChampSelect,
                sp.GetRequiredService<SidecarEventHub>(), sp.GetRequiredService<SidecarBackgroundWork>(),
                sp.GetRequiredService<ILogger<AiClipWorker>>());
        });

        // LCU detection and desktop event delivery.
        services.AddSingleton<IMessenger>(WeakReferenceMessenger.Default);

        services.AddSingleton<LcuLiveState>();
        services.AddSingleton<SidecarEventHub>();

        services.AddSingleton<ILcuCredentialDiscovery, LcuCredentialDiscovery>();
        services.AddSingleton<IGameEndCaptureService, GameEndCaptureService>();
        services.AddSingleton<IMissedGameDecisionRepository, MissedGameDecisionRepository>();
        services.AddSingleton<IMatchHistoryReconciliationService, MatchHistoryReconciliationService>();

        services.AddHttpClient("LcuClient")
            .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { ServerCertificateCustomValidationCallback = BypassLcuSsl });
        services.AddSingleton<ILcuClient>(sp => new LcuClient(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient("LcuClient"),
            sp.GetRequiredService<ILogger<LcuClient>>()));
        services.AddHttpClient<ILiveEventApi, LiveEventApi>("LiveEventApi")
            .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { ServerCertificateCustomValidationCallback = BypassLcuSsl });

        // Hosted services stop in reverse order: coordinator, monitor, then accepted work.
        services.AddSingleton<SidecarBackgroundWork>();
        services.AddHostedService(sp => sp.GetRequiredService<SidecarBackgroundWork>());
        services.AddSingleton<SidecarJobs>();
        services.AddSingleton<GameMonitorService>();
        services.AddSingleton<PracticeCaptureService>();
        services.AddSingleton<IGameMonitorService>(sp => sp.GetRequiredService<GameMonitorService>());
        if (!isolatedHostTest) services.AddHostedService(sp => sp.GetRequiredService<GameMonitorService>());

        services.AddSingleton<HardStopEnforcer>(sp =>
        {
            var write = sp.GetRequiredService<WriteServices>();
            return new HardStopEnforcer(
                write.Rules,
                write.Games,
                write.HardStops,
                sp.GetRequiredService<ILcuClient>(),
                sp.GetRequiredService<SidecarEventHub>(),
                sp.GetRequiredService<LcuLiveState>(),
                sp.GetRequiredService<ILogger<HardStopEnforcer>>());
        });
        services.AddSingleton<SidecarGameFlowCoordinator>();
        if (!isolatedHostTest) services.AddHostedService(sp => sp.GetRequiredService<SidecarGameFlowCoordinator>());

        services.AddSingleton(sp =>
        {
            var write = sp.GetRequiredService<WriteServices>();
            return new RecentGameRecovery(
                sp.GetRequiredService<ILcuClient>(), sp.GetRequiredService<IMatchHistoryReconciliationService>(),
                sp.GetRequiredService<SidecarGameFlowCoordinator>().SaveRecoveredGameAsync, write.Games,
                sp.GetRequiredService<SidecarBackgroundWork>(),
                write.BackupGuard.EnsureBackedUpAsync,
                (type, payload) => sp.GetRequiredService<SidecarEventHub>().Publish(type, payload),
                sp.GetRequiredService<ILogger<RecentGameRecovery>>());
        });

        services.AddHttpClient<IRiotChampionDataClient, RiotChampionDataClient>(c => c.Timeout = TimeSpan.FromSeconds(30));
        services.AddSingleton<PreGameIntelService>();
        services.AddSingleton<PreGameSnapshotBuilder>();
        return services;
    }

    private static bool BypassLcuSsl(HttpRequestMessage request, X509Certificate2? cert, X509Chain? chain, SslPolicyErrors errors)
        => errors == SslPolicyErrors.None || request.RequestUri?.IsLoopback == true;
}
