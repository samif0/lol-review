using Revu.Core.Data;
using Revu.Core.Data.Repositories;
using Revu.Core.Models;
using Revu.Core.Services;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging.Abstractions;
using System.Text.RegularExpressions;

namespace Revu.Core.Tests;

/// <summary>
/// A [Fact] that runs only on Windows. Revu ships Windows-only and CI runs on
/// windows-latest, but a few tests pin NTFS / Win32 file semantics (the Hidden
/// attribute, FileShare.None sharing violations) that Unix cannot express —
/// on a Linux dev box those are skipped, not failed, so the rest of the suite
/// stays a meaningful signal there.
/// </summary>
public sealed class WindowsFactAttribute : FactAttribute
{
    public WindowsFactAttribute()
    {
        if (!OperatingSystem.IsWindows())
        {
            Skip = "Pins Windows file-system semantics; runs on the windows-latest CI job.";
        }
    }
}

/// <summary>
/// Builds a test database the way the sidecar builds a real one: a fresh file in
/// WAL mode (WriteSqliteConnectionFactory), then the additive schema and the
/// idempotent seeds and indexes (SidecarStartup). Tests never run a schema path
/// production does not.
/// </summary>
internal static class StartupSchema
{
    public static async Task ApplyAsync(IDbConnectionFactory factory, DatabaseInitializer initializer)
    {
        using (var connection = factory.CreateConnection())
        using (var wal = connection.CreateCommand())
        {
            wal.CommandText = "PRAGMA journal_mode=WAL;";
            await wal.ExecuteNonQueryAsync();
        }

        await initializer.ApplyAdditiveSchemaAsync();
        await initializer.ApplySeedsAndIndexesAsync();
    }
}

internal sealed class TestDatabaseScope : IDisposable
{
    private readonly string _rootDirectory;

    public TestDatabaseScope()
    {
        _rootDirectory = Path.Combine(Path.GetTempPath(), "Revu.Core.Tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_rootDirectory);
        DatabasePath = Path.Combine(_rootDirectory, "test.db");

        ConnectionFactory = new SqliteConnectionFactory(NullLogger<SqliteConnectionFactory>.Instance, DatabasePath);
        Initializer = new DatabaseInitializer(ConnectionFactory, NullLogger<DatabaseInitializer>.Instance);

        Games = new GameRepository(ConnectionFactory, new NoopBackupService());
        GameEvents = new GameEventsRepository(ConnectionFactory);
        DerivedEvents = new DerivedEventsRepository(ConnectionFactory);
        Evidence = new EvidenceRepository(ConnectionFactory);
        Objectives = new ObjectivesRepository(ConnectionFactory);
        Prompts = new PromptsRepository(ConnectionFactory);
        MatchupNotes = new MatchupNotesRepository(ConnectionFactory);
        Matchups = new MatchupsRepository(ConnectionFactory);
        Vod = new VodRepository(ConnectionFactory);
        SessionLog = new SessionLogRepository(ConnectionFactory);
        CoachingStints = new CoachingStintsRepository(ConnectionFactory);
        ConceptTags = new ConceptTagRepository(ConnectionFactory);
        ReviewDrafts = new ReviewDraftRepository(ConnectionFactory);
        MissedGameDecisions = new MissedGameDecisionRepository(ConnectionFactory);
    }

    public string DatabasePath { get; }

    public IDbConnectionFactory ConnectionFactory { get; }

    public DatabaseInitializer Initializer { get; }

    public GameRepository Games { get; }

    public GameEventsRepository GameEvents { get; }

    public DerivedEventsRepository DerivedEvents { get; }

    public EvidenceRepository Evidence { get; }

    public ObjectivesRepository Objectives { get; }

    public PromptsRepository Prompts { get; }

    public MatchupNotesRepository MatchupNotes { get; }

    public MatchupsRepository Matchups { get; }

    public VodRepository Vod { get; }

    public SessionLogRepository SessionLog { get; }

    public CoachingStintsRepository CoachingStints { get; }

    public ConceptTagRepository ConceptTags { get; }

    public ReviewDraftRepository ReviewDrafts { get; }

    public MissedGameDecisionRepository MissedGameDecisions { get; }

    public Task InitializeAsync() => StartupSchema.ApplyAsync(ConnectionFactory, Initializer);

    public SqliteConnection OpenConnection() => ConnectionFactory.CreateConnection();

    /// <summary>
    /// Closes the idle pooled connections to this scope's database, and only those.
    /// SqliteConnection.ClearAllPools() is process-wide: when it runs while another
    /// test class is opening a connection, Microsoft.Data.Sqlite can take that
    /// connection for a leaked one and dispose its handle, and the other test fails
    /// with ObjectDisposedException ('SQLitePCL.sqlite3') on its first command.
    /// A test that needs the process-wide clear, or drives product code that does
    /// it, belongs in <see cref="ProcessWidePoolClearCollection"/>.
    /// </summary>
    public void ReleasePooledConnections()
    {
        // The pool is keyed by the connection string, so ask the factory for a
        // connection rather than rebuilding its string here.
        using var connection = ConnectionFactory.CreateConnection();
        SqliteConnection.ClearPool(connection);
    }

    public void Dispose()
    {
        // Pooled shared-cache connections keep test.db open; without clearing them
        // the delete fails silently and every scope leaks a database under %TEMP%.
        try
        {
            ReleasePooledConnections();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Test database pool not cleared: {_rootDirectory} ({ex.Message})");
        }

        try
        {
            Directory.Delete(_rootDirectory, recursive: true);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Test database folder not removed: {_rootDirectory} ({ex.Message})");
        }
    }
}

/// <summary>
/// The test classes that clear every connection pool in the process: directly, or by
/// driving product code that does (BackupService reset and restore, AppDataMigrator).
/// xUnit runs a collection with parallelization disabled after all the parallel ones
/// have finished, one class at a time, so a process-wide clear here can no longer
/// dispose a connection that another test class is opening.
/// </summary>
[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class ProcessWidePoolClearCollection
{
    public const string Name = "Process-wide SQLite pool clear";
}

public sealed partial class ProcessWidePoolClearGuardTests
{
    [Fact]
    public async Task DisposingAScope_ReleasesItsOwnDatabase_AndLeavesOtherScopesPooledConnectionsOpen()
    {
        using var other = new TestDatabaseScope();
        await other.InitializeAsync();
        SQLitePCL.sqlite3 pooledHandle;
        using (var connection = other.OpenConnection())
        {
            pooledHandle = connection.Handle!;
        }

        var disposed = new TestDatabaseScope();
        await disposed.InitializeAsync();
        disposed.Dispose();

        Assert.False(File.Exists(disposed.DatabasePath), "a disposed scope must release and delete its own database");
        using var reopened = other.OpenConnection();
        Assert.Same(pooledHandle, reopened.Handle);
        Assert.False(pooledHandle.IsClosed, "another scope's pooled connection was closed");
    }

    [Fact]
    public void TestsThatClearEveryPool_AreInTheSerialCollection()
    {
        var root = CountedGamesGuardTests.RepoRoot();
        var clearCall = new Regex(@"\bClearAllPools\s*\(");

        // The Revu.Core types that clear every pool, by the file that makes the call
        // (BackupService.Restore.cs is BackupService).
        var productTypes = SourceFiles(Path.Combine(root, "src", "Revu.Core"))
            .Where(path => clearCall.IsMatch(Code(path)))
            .Select(path => Path.GetFileName(path).Split('.')[0])
            .Distinct()
            .ToList();
        Assert.Contains("BackupService", productTypes);

        var reachesAClear = new Regex(
            clearCall + "|" + string.Join("|", productTypes.Select(type => $@"\b{Regex.Escape(type)}\b")));
        var offenders = SourceFiles(Path.Combine(root, "src", "Revu.Core.Tests"))
            .Where(path => reachesAClear.IsMatch(Code(path))
                && !File.ReadAllText(path).Contains("[Collection(ProcessWidePoolClearCollection.Name)]", StringComparison.Ordinal))
            .Select(path => Path.GetFileName(path))
            .ToList();

        Assert.True(offenders.Count == 0,
            "These test files call SqliteConnection.ClearAllPools() or use a Revu.Core type that does ("
            + string.Join(", ", productTypes) + "). A process-wide clear can dispose a connection another test class "
            + "is opening. Use TestDatabaseScope.ReleasePooledConnections(), or mark the class "
            + "[Collection(ProcessWidePoolClearCollection.Name)]:\n" + string.Join("\n", offenders));
    }

    private static IEnumerable<string> SourceFiles(string directory) =>
        Directory.EnumerateFiles(directory, "*.cs", SearchOption.AllDirectories)
            .Where(path => !path.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}", StringComparison.Ordinal)
                && !path.Contains($"{Path.DirectorySeparatorChar}bin{Path.DirectorySeparatorChar}", StringComparison.Ordinal));

    /// <summary>The file without its comments and string literals, so a mention is not a use.</summary>
    private static string Code(string path) => CommentsAndStrings().Replace(File.ReadAllText(path), " ");

    [GeneratedRegex(@"//[^\n]*|/\*.*?\*/|""(?:[^""\\\n]|\\.)*""", RegexOptions.Singleline)]
    private static partial Regex CommentsAndStrings();
}

internal sealed class TestConfigService : IConfigService
{
    public TestConfigService(AppConfig? config = null)
    {
        Current = config ?? new AppConfig();
    }

    public AppConfig Current { get; private set; }

    public string GithubToken => Current.GithubToken;

    public bool TiltFixEnabled => Current.TiltFixMode;

    public string ClipsFolder => Current.ClipsFolder;

    public int ClipsMaxSizeMb => Current.ClipsMaxSizeMb;

    public bool BackupEnabled => Current.BackupEnabled;

    public string BackupFolder => Current.BackupFolder;

    public Dictionary<string, string> Keybinds => GetKeybinds();

    public string RiotSessionToken => Current.RiotSessionToken;
    public string RiotSessionEmail => Current.RiotSessionEmail;
    public long RiotSessionExpiresAt => Current.RiotSessionExpiresAt;
    public string RiotId => Current.RiotId;
    public string RiotRegion => Current.RiotRegion;
    public string RiotPuuid => Current.RiotPuuid;
    public string PrimaryRole => Current.PrimaryRole;
    public bool OnboardingSkipped => Current.OnboardingSkipped;
    public bool MinimizeDuringGame => Current.MinimizeDuringGame;
    public bool AutoTimelineClippingEnabled => Current.AutoTimelineClippingEnabled;
    public bool AutoTimelineClippingHintDismissed => Current.AutoTimelineClippingHintDismissed;
    public bool AutoClipObjectivesEnabled => Current.AutoClipObjectivesEnabled;
    public bool AiClipsAutoEnabled => Current.AiClipsAutoEnabled;

    public bool HasValidRiotSession =>
        !string.IsNullOrWhiteSpace(RiotSessionToken)
        && RiotSessionExpiresAt > DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    public bool RiotProxyEnabled =>
        HasValidRiotSession
        && !string.IsNullOrWhiteSpace(RiotId)
        && RiotId.Contains('#')
        && !string.IsNullOrWhiteSpace(RiotRegion);

    public bool OnboardingComplete =>
        OnboardingSkipped
        || (RiotProxyEnabled && !string.IsNullOrEmpty(PrimaryRole));

    public Task<AppConfig> LoadAsync() => Task.FromResult(Current);

    public Task SaveAsync(AppConfig config)
    {
        Current = config;
        return Task.CompletedTask;
    }

    public Task ClearSessionAsync()
    {
        Current.RiotSessionToken = "";
        Current.RiotSessionEmail = "";
        Current.RiotSessionExpiresAt = 0;
        return Task.CompletedTask;
    }

    public Dictionary<string, string> GetKeybinds()
    {
        var merged = new Dictionary<string, string>(AppConfig.DefaultKeybinds);
        foreach (var pair in Current.Keybinds)
        {
            merged[pair.Key] = pair.Value;
        }

        return merged;
    }
}

internal static class TestGameStatsFactory
{
    public static GameStats Create(
        long gameId,
        string champion = "Ahri",
        bool win = true,
        long? timestamp = null,
        string gameMode = "Ranked Solo",
        int durationSeconds = 1800)
    {
        return new GameStats
        {
            GameId = gameId,
            Timestamp = timestamp ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            GameDuration = durationSeconds,
            GameMode = gameMode,
            GameType = "MATCHED_GAME",
            QueueType = "Ranked Solo/Duo",
            SummonerName = "Tester",
            ChampionName = champion,
            ChampionId = 103,
            TeamId = 100,
            Position = "MIDDLE",
            Win = win,
            Kills = 8,
            Deaths = 3,
            Assists = 6,
            KdaRatio = 4.67,
            CsTotal = 210,
            CsPerMin = 7.0,
            VisionScore = 24,
            TeamKills = 20,
            KillParticipation = 70,
        };
    }
}

/// <summary>
/// Test double for IBackupService — backups are disk-touching side effects
/// the repo layer doesn't need to exercise during unit tests.
/// </summary>
internal sealed class NoopBackupService : IBackupService
{
    public Task CreateSafetyBackupAsync(string reason) => Task.CompletedTask;
    public Task RunBackupAsync() => Task.CompletedTask;
    public Task<IReadOnlyList<BackupFileInfo>> ListBackupsAsync() =>
        Task.FromResult<IReadOnlyList<BackupFileInfo>>(Array.Empty<BackupFileInfo>());
    public Task<ResetResult> ResetAllDataAsync() =>
        Task.FromResult(new ResetResult(true, "", null));
    public Task<RestoreResult> RestoreFromBackupAsync(string backupFilePath) =>
        Task.FromResult(new RestoreResult(true, null, null));
}
