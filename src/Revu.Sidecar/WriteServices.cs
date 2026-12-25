#nullable enable

using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Revu.Core.Data;
using Revu.Core.Data.Repositories;
using Revu.Core.Services;

namespace Revu.Sidecar;

/// <summary>
/// Isolated dependency graph for the sidecar's WRITE endpoints.
///
/// <para>
/// Reads and writes are physically separated: the main app DI container uses the
/// <see cref="ReadOnlySqliteConnectionFactory"/>, so no read path can ever write.
/// This container is built ONLY with the <see cref="WriteSqliteConnectionFactory"/>
/// and holds only the Revu.Core write repositories/services the daily-loop actions
/// need. The write endpoints resolve services from here.
/// </para>
///
/// <para>
/// We reuse Revu.Core's tested write methods verbatim (the same code the WinUI app
/// ran) rather than hand-rolling SQL. Schema ownership now lives in the sidecar
/// (WinUI is gone): startup runs DatabaseInitializer.ApplyAdditiveSchemaAsync (the
/// additive, non-destructive subset only), and the write factory's P-041 recovery
/// stages the same additive pass when re-creating a never-existed fresh-install DB.
/// The destructive normalize/seed phases of InitializeAsync are never run here.
/// </para>
/// </summary>
public sealed class WriteServices : IDisposable
{
    private readonly ServiceProvider _provider;
    private readonly SidecarBackgroundWork? _backgroundWork;
    private readonly ILogger<WriteServices> _logger;

    // v3.11: the event corrections ledger (POST /api/event/correct, /api/correction/revert)
    // wrapped in the rule-F workflow (derived recompute + pattern re-materialize after a
    // fix), and the rule-G startup sweep (event_key stamping + orphan resolution).
    public EventCorrectionWorkflow EventCorrections => _provider.GetRequiredService<EventCorrectionWorkflow>();
    public EventCorrectionSweep EventCorrectionSweep => _provider.GetRequiredService<EventCorrectionSweep>();

    public WriteServices(
        ILoggerFactory loggerFactory,
        SidecarBackgroundWork? backgroundWork = null,
        Revu.Core.Lcu.ILcuClient? lcu = null,
        IConfigService? sharedConfig = null)
    {
        _backgroundWork = backgroundWork;
        _logger = loggerFactory.CreateLogger<WriteServices>();
        var services = new ServiceCollection();
        services.AddSingleton(loggerFactory);
        services.AddLogging();

        // Write-capable DB factory (ReadWrite, no create, no migrate).
        services.AddSingleton<IDbConnectionFactory, WriteSqliteConnectionFactory>();

        // Core dependencies the write repos/services need (mirrors the read graph
        // in Program.cs, but bound to the WRITE factory).
        services.AddSingleton<IProtectedSecretStore, ProtectedSecretStore>();
        // One ConfigService for the whole sidecar (the read graph's, injected by DI).
        // config.json is a file, not the database, so the read/write split adds nothing;
        // two instances kept separate caches and locks, so reads went stale after a save
        // and two writers could replace the file under each other.
        if (sharedConfig is not null) services.AddSingleton(sharedConfig);
        else services.AddSingleton<IConfigService, ConfigService>();
        services.AddSingleton<IBackupService, BackupService>();

        // Repositories the daily-loop writes need. GameRepository implements
        // several interfaces; register the concrete once and expose the slices.
        services.AddSingleton<GameRepository>();
        services.AddSingleton<IGameRepository>(sp => sp.GetRequiredService<GameRepository>());
        services.AddSingleton<IGameHistoryQuery>(sp => sp.GetRequiredService<GameRepository>());
        services.AddSingleton<ISessionLogRepository, SessionLogRepository>();
        // v3.3: coaching stints (POST /api/stint/start, /api/stint/end; block
        // start stamps the active stint's id + block number onto sessions).
        services.AddSingleton<ICoachingStintsRepository, CoachingStintsRepository>();
        services.AddSingleton<IObjectivesRepository, ObjectivesRepository>();
        // Rules CRUD (create / update / toggle / delete). Reuses the same
        // schema-tolerant RulesRepository the WinUI app writes through, bound to
        // the WRITE factory here. The read graph (Program.cs) has its own
        // read-only IRulesRepository for the GET /api/rules snapshot.
        services.AddSingleton<IRulesRepository, RulesRepository>();
        // v3.7: the hard-stop intervention log (enforcer writes, override writes).
        services.AddSingleton<IHardStopsRepository, HardStopsRepository>();
        services.AddSingleton<ITiltCheckRepository, TiltCheckRepository>();
        services.AddSingleton<IMatchupNotesRepository, MatchupNotesRepository>();
        // v3.9: matchup journal cards (POST /api/matchup/*).
        services.AddSingleton<IMatchupsRepository, MatchupsRepository>();
        services.AddSingleton<IConceptTagRepository, ConceptTagRepository>();
        services.AddSingleton<IReviewDraftRepository, ReviewDraftRepository>();
        services.AddSingleton<IEvidenceRepository, EvidenceRepository>();
        services.AddSingleton<IVodRepository, VodRepository>();
        // 3.14 narrated clips: the narration rows, the eviction protected set, the
        // narrated-clip renderer and the transcription chunk exporter.
        services.AddSingleton<IClipNarrationRepository, ClipNarrationRepository>();
        services.AddSingleton<IClipRetentionGuard, ClipRetentionGuard>();
        services.AddSingleton<INarrationMixer, NarrationMixer>();
        services.AddSingleton<INarrationTranscriptChunker, NarrationTranscriptChunker>();
        services.AddSingleton<RecordingLinkStore>();
        // Review-page write slices (Batch 2): per-death cause classification,
        // per-objective custom-prompt answers. (Evidence triage reuses the
        // IEvidenceRepository above; focus-adherence reuses ISessionLogRepository;
        // objective practiced-flag side-effects reuse IObjectivesRepository.)
        services.AddSingleton<IDeathClassificationsRepository, DeathClassificationsRepository>();
        services.AddSingleton<IPromptsRepository, PromptsRepository>();

        // Clip extraction is on demand.
        services.AddSingleton<IClipService, ClipService>();
        // On-demand objective auto-clipper (POST /api/clip/auto-objectives). Reuses
        // the ClipService + the objective/event/evidence repos registered here.
        services.AddSingleton<IAutoClipService, AutoClipService>();

        // The review save: the big multi-table write, committed as one transaction
        // (DbWriteSession over the write factory above).
        services.AddSingleton<IReviewWorkflowService, ReviewWorkflowService>();

        // v3.5: pattern-evidence materializer — writes the evidence rows the
        // pattern detectors count (inferred regions, gank deaths, death audits,
        // review-signal anchors). Hooked at game end, death classify/clear,
        // review save, and the startup window backfill.
        services.AddSingleton<IPatternEvidenceMaterializer, PatternEvidenceMaterializer>();

        // ── Live game-end capture (Batch 5 / LCU) ─────────────────────────────
        // The hosted GameMonitorService captures end-of-game stats and fires a
        // GameEndedMessage; the SidecarGameFlowCoordinator runs the SAME game-save
        // workflow the WinUI ShellViewModel did, so live-captured games keep
        // recording. IGameService persists the game row + session log + derived
        // events + VOD match; IGameLifecycleWorkflowService layers practiced-
        // objective recording + criteria evaluation on top. Extra deps it needs:
        //   • IGameEventsRepository / IDerivedEventsRepository — GameService writes
        //     the kill-feed + derived-event rows for the captured game.
        //   • IMissedGameDecisionRepository — reconcile dismissals.
        services.AddSingleton<IGameEventsRepository, GameEventsRepository>();
        // v3.11: the corrections ledger (schema v16) + its sidecar workflow and sweep.
        services.AddSingleton<IEventCorrectionsRepository, EventCorrectionsRepository>();
        services.AddSingleton<EventCorrectionWorkflow>();
        services.AddSingleton<EventCorrectionSweep>();
        services.AddSingleton<IDerivedEventsRepository, DerivedEventsRepository>();
        services.AddSingleton<IMissedGameDecisionRepository, MissedGameDecisionRepository>();
        services.AddSingleton<IGameService, GameService>();
        services.AddSingleton<IGameLifecycleWorkflowService, GameLifecycleWorkflowService>();

        // ── Riot auth / account / clip-share / backfill (Batch 4) ─────────────
        // SECURITY: the session token persists via IConfigService -> the DPAPI
        // IProtectedSecretStore registered above (write-graph). These HTTP clients
        // talk to the Cloudflare proxy (RiotProxyEndpoint.BaseUrl); the proxy
        // injects the server-side Riot key. Timeouts mirror the WinUI app's
        // ServiceCollectionExtensions registration verbatim so a hung request can't
        // wedge the sidecar (30s auth/match). The clip-share and transcription clients
        // have NO client-wide timeout (a 2 GB multipart share runs for many minutes);
        // every request they send carries its own linked-CTS timeout instead.
        services.AddHttpClient<IRiotAuthClient, RiotAuthClient>(c => c.Timeout = TimeSpan.FromSeconds(30));
        services.AddHttpClient<IRiotMatchClient, RiotMatchClient>(c => c.Timeout = TimeSpan.FromSeconds(30));
        services.AddHttpClient<IClipUploadService, ClipUploadService>(c => c.Timeout = Timeout.InfiniteTimeSpan);
        services.AddHttpClient<ITranscriptionClient, TranscriptionClient>(c => c.Timeout = Timeout.InfiniteTimeSpan);
        services.AddHttpClient<IAiClipClient, AiClipClient>(c => c.Timeout = Timeout.InfiniteTimeSpan);
        services.AddSingleton<IAiClipFrameReader, AiClipFrameReader>();
        // 4.2 full-game sharing: the same typed ClipUploadService speaks the /vod-shares routes,
        // and the share copy encoder caches its probed (ffmpeg, H.264 encoder) pair for the process.
        services.AddTransient<IVodShareClient>(sp => (ClipUploadService)sp.GetRequiredService<IClipUploadService>());
        // 4.4: cached HLS self-tests and each account's measured upload speed (a cache, safe to lose).
        services.AddSingleton(sp => new VodShareMemory(AppDataPaths.VodShareMemoryPath, sp.GetRequiredService<ILogger<VodShareMemory>>()));
        services.AddSingleton<IVodShareEncoder, VodShareEncoder>();
        // Backfill services walk games missing enemy_laner / laning@10 / map state
        // and resolve them via Match-V5 (through IRiotMatchClient). All write to
        // GameRepository; the map-state leg also writes derived game_events rows.
        services.AddSingleton<EnemyLanerBackfillService>();
        // 3.14.1: remake verdicts from League's early-surrender flag (post-game Match-V5
        // confirmation + the startup sweep). The app's LCU client, when the host has one,
        // lets the sweep ask the local client's match history first.
        services.AddSingleton(sp => new RemakeCheckService(
            sp.GetRequiredService<IGameRepository>(),
            lcu,
            sp.GetRequiredService<IRiotMatchClient>(),
            sp.GetRequiredService<IConfigService>(),
            sp.GetRequiredService<ILogger<RemakeCheckService>>()));
        services.AddSingleton<LaningBackfillService>();
        services.AddSingleton<MapStateBackfillService>();

        // One-time safety backup guard (first write of a session).
        services.AddSingleton<SessionBackupGuard>();

        _provider = services.BuildServiceProvider();
    }

    /// <summary>One transaction over the write factory for a multi-table endpoint write;
    /// the repository calls it joins commit or roll back together.</summary>
    public DbWriteSession BeginWriteSession() => DbWriteSession.Begin(_provider.GetRequiredService<IDbConnectionFactory>());

    public ISessionLogRepository SessionLog => _provider.GetRequiredService<ISessionLogRepository>();
    // Coaching stints (POST /api/stint/start, /api/stint/end, GET /api/stint).
    public ICoachingStintsRepository CoachingStints => _provider.GetRequiredService<ICoachingStintsRepository>();
    public IObjectivesRepository Objectives => _provider.GetRequiredService<IObjectivesRepository>();
    public ITiltCheckRepository TiltChecks => _provider.GetRequiredService<ITiltCheckRepository>();
    public IHardStopsRepository HardStops => _provider.GetRequiredService<IHardStopsRepository>();
    public IReviewWorkflowService ReviewWorkflow => _provider.GetRequiredService<IReviewWorkflowService>();
    // Skip needs to discard any autosaved draft (a skipped game must not
    // resurrect abandoned text on its next open); save/delete clear the draft
    // inside ReviewWorkflowService already.
    public IReviewDraftRepository ReviewDrafts => _provider.GetRequiredService<IReviewDraftRepository>();
    public IBackupService Backup => _provider.GetRequiredService<IBackupService>();
    // App config read-modify-write (POST /api/config/save). Reuses the WRITE-graph
    // ConfigService so it mutates the application's config.json; never
    // touches secrets beyond what IConfigService.SaveAsync already round-trips.
    public IConfigService Config => _provider.GetRequiredService<IConfigService>();
    // Game deletion (POST /api/game/delete). GameRepository.DeleteAsync cascades
    // across child tables in a transaction and snapshots a DB backup first.
    public IGameRepository Games => _provider.GetRequiredService<IGameRepository>();
    // Rules CRUD (POST /api/rule/create, /update, /toggle, /delete). Reuses the
    // schema-tolerant RulesRepository write methods verbatim. Delete is a hard
    // DELETE FROM rules — the frontend confirms before calling.
    public IRulesRepository Rules => _provider.GetRequiredService<IRulesRepository>();
    // v3.9: matchup journal cards (POST /api/matchup/create, /from-last-game,
    // /update, /notes, /delete). Validation lives in the repository; the routes
    // turn its ArgumentException into the 400 the page shows inline.
    public IMatchupsRepository Matchups => _provider.GetRequiredService<IMatchupsRepository>();

    // ── Review-page write slices (Batch 2) ───────────────────────────────────
    // Shared evidence triage (Review + VOD both POST these): polarity, objective
    // attach, status (dismiss/evidence/highlight). Reused verbatim from the WinUI
    // app's IEvidenceRepository.
    public IEvidenceRepository Evidence => _provider.GetRequiredService<IEvidenceRepository>();
    // Concept-tag catalog (find-or-create by name for free-text review tags).
    public IConceptTagRepository ConceptTags => _provider.GetRequiredService<IConceptTagRepository>();
    // VOD bookmark CRUD (POST /api/bookmark/add, /note, /delete, /objective, /tag,
    // /quality). VodRepository is already registered above (it's a
    // ReviewWorkflowService dependency); this exposes the write slice for the VOD
    // player's Quick Bookmark + bookmark-list edit actions. Media extraction is
    // exposed separately through Clips; these are bookmark and tagging writes.
    public IVodRepository Vod => _provider.GetRequiredService<IVodRepository>();
    public RecordingLinkStore RecordingLinks => _provider.GetRequiredService<RecordingLinkStore>();
    // Per-death cause classification (POST /api/death/classify, /api/death/clear).
    public IDeathClassificationsRepository DeathClassifications => _provider.GetRequiredService<IDeathClassificationsRepository>();
    // Per-objective custom-prompt answers (POST /api/prompt/answer/save).
    public IPromptsRepository Prompts => _provider.GetRequiredService<IPromptsRepository>();
    // Per-game focus-adherence (POST /api/focus-adherence) reuses the SessionLog
    // property above; objective practiced-flag side-effects on evidence-attach
    // reuse the Objectives property above.

    // ── Clip extraction (Batch 3) ─────────────────────────────────────────────
    // ffmpeg clip extraction (POST /api/clip/extract, POST /api/pattern/moment/note).
    // ClipService is already registered above; this
    // exposes the write slice. ExtractClipAsync writes the .mp4 to ClipsFolder, then
    // the endpoint upserts the bookmark + evidence row — mirroring the WinUI VOD
    // player's ExtractClipCommand verbatim. Its ctor needs IConfigService + logger
    // (the read-the-ffmpeg-path + folder-size deps), both registered above.
    public IClipService Clips => _provider.GetRequiredService<IClipService>();
    // On-demand objective auto-clip (POST /api/clip/auto-objectives). Batch-extracts
    // ~45s clips around objective-tied timeline events, reusing Clips + the shared
    // ClipPersistence tail. Gated by config.AutoClipObjectivesEnabled.
    public IAutoClipService AutoClip => _provider.GetRequiredService<IAutoClipService>();
    // App-config READ (ClipsFolder for the clip output dir). The Config property
    // above is the same singleton; alias kept explicit for the clip endpoints.

    // ── Riot auth / account / clip-share / backfill (Batch 4) ─────────────────
    // SECURITY-SENSITIVE: these endpoints persist the session token (DPAPI via
    // IConfigService/IProtectedSecretStore) and upload user clips. They MUST run
    // through THIS write container (the read-graph in Program.cs is read-only and
    // can't save config). Reused verbatim from Revu.Core — never hand-rolled.
    //
    // POST /api/auth/login|verify|signup|logout|resolve, GET /api/auth/status.
    public IRiotAuthClient RiotAuth => _provider.GetRequiredService<IRiotAuthClient>();
    // POST /api/clip/upload — IClipUploadService.UploadAsync(clipPath, token, ...)
    // returns the public revu.lol URL, then SetBookmarkShareUrlAsync persists it.
    public IClipUploadService ClipUpload => _provider.GetRequiredService<IClipUploadService>();
    // 4.2 full-game sharing: status, the share copy's multipart upload and its markers
    // (the remote delete is ClipUpload.DeleteAsync, kind-agnostic on the proxy).
    public IVodShareClient VodShare => _provider.GetRequiredService<IVodShareClient>();
    public IVodShareEncoder VodShareEncoder => _provider.GetRequiredService<IVodShareEncoder>();
    public VodShareMemory VodShareMemory => _provider.GetRequiredService<VodShareMemory>();

    // ── 3.14 narrated clips ───────────────────────────────────────────────────
    // clip_narrations rows (POST /api/clip/narration/*, the share and transcription
    // workers), the clips-folder eviction protected set (also wired into ClipService),
    // the narrated-clip renderer, POST /transcribe, and the chunk exporter.
    public IClipNarrationRepository ClipNarrations => _provider.GetRequiredService<IClipNarrationRepository>();
    public IClipRetentionGuard ClipRetention => _provider.GetRequiredService<IClipRetentionGuard>();
    public INarrationMixer NarrationMixer => _provider.GetRequiredService<INarrationMixer>();
    public ITranscriptionClient Transcription => _provider.GetRequiredService<ITranscriptionClient>();
    // AI clip finding: the proxy's /ai-clips routes and the stills they are sent.
    public IAiClipClient AiClips => _provider.GetRequiredService<IAiClipClient>();
    public IAiClipFrameReader AiClipFrames => _provider.GetRequiredService<IAiClipFrameReader>();
    public INarrationTranscriptChunker TranscriptChunker => _provider.GetRequiredService<INarrationTranscriptChunker>();
    // POST /api/backfill/start — enemy-laner + laning@10 + map-state resolution via Match-V5.
    public EnemyLanerBackfillService EnemyLanerBackfill => _provider.GetRequiredService<EnemyLanerBackfillService>();
    public RemakeCheckService RemakeCheck => _provider.GetRequiredService<RemakeCheckService>();
    public LaningBackfillService LaningBackfill => _provider.GetRequiredService<LaningBackfillService>();
    public MapStateBackfillService MapStateBackfill => _provider.GetRequiredService<MapStateBackfillService>();

    // ── Live game-end capture (Batch 5 / LCU) ─────────────────────────────────
    // The end-of-game persistence the SidecarGameFlowCoordinator runs when the
    // hosted GameMonitorService fires GameEndedMessage. ProcessGameEndAsync saves
    // the game row + session_log + derived events + VOD match, then records the
    // pre-game practiced objectives and evaluates structured criteria — the exact
    // workflow the WinUI ShellViewModel invoked. Bound to the WRITE graph.
    public IGameLifecycleWorkflowService GameLifecycle => _provider.GetRequiredService<IGameLifecycleWorkflowService>();

    // v3.5: pattern-evidence materializer (game-end hook, death classify/clear,
    // review-save signals, startup window backfill).
    public IPatternEvidenceMaterializer PatternMaterializer => _provider.GetRequiredService<IPatternEvidenceMaterializer>();

    public SessionBackupGuard BackupGuard => _provider.GetRequiredService<SessionBackupGuard>();

    // The write graph's resolved DB path — used by endpoints to diagnose open
    // failures (SqliteOpenHealth.Describe) with the path writes actually target.
    public string DatabasePath => _provider.GetRequiredService<IDbConnectionFactory>().DatabasePath;

    public void Dispose()
    {
        if (_backgroundWork?.HasOutstandingWork == true)
        {
            _logger.LogCritical("Write services still have pending work after shutdown timed out; " +
                "their database services will not be disposed underneath an active operation.");
            return;
        }
        _provider.Dispose();
    }
}

/// <summary>
/// Ensures a safety backup is taken before the FIRST write of a sidecar session —
/// belt-and-suspenders on top of Revu.Core's own pre-destructive-op backups.
/// Idempotent: subsequent writes in the same session skip it.
/// </summary>
public sealed class SessionBackupGuard
{
    private readonly IBackupService _backup;
    private readonly ILogger<SessionBackupGuard> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private bool _done;

    public SessionBackupGuard(IBackupService backup, ILogger<SessionBackupGuard> logger)
    {
        _backup = backup;
        _logger = logger;
    }

    /// <summary>
    /// Take a one-time safety backup before the first write. Failure to back up
    /// is logged but does NOT block the write (the named pre-tauri snapshot and
    /// Revu.Core's own safety backups remain the primary nets); however we prefer
    /// to surface it.
    /// </summary>
    public async Task EnsureBackedUpAsync()
    {
        if (_done) return;
        await _gate.WaitAsync();
        try
        {
            if (_done) return;
            try
            {
                await _backup.CreateSafetyBackupAsync("sidecar-first-write");
                _logger.LogInformation("Sidecar first-write safety backup created.");
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Sidecar first-write safety backup failed (continuing).");
            }
            _done = true;
        }
        finally
        {
            _gate.Release();
        }
    }
}
