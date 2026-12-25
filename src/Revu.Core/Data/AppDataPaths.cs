#nullable enable

namespace Revu.Core.Data;

/// <summary>
/// Centralized paths for install-owned files and user-owned data.
/// User data must not live under the Velopack install root because reinstall or
/// uninstall may recreate that directory tree.
/// </summary>
public static class AppDataPaths
{
    private static readonly string LocalAppDataRoot = GetLocalAppDataRoot();

    /// <summary>
    /// Velopack install root. This tree is installer-owned. Named "LoLReview"
    /// because that matches the Velopack <c>packId</c> — changing that would
    /// break auto-update for existing installs, so this name is permanent.
    /// </summary>
    public static string InstallRoot => Path.Combine(LocalAppDataRoot, "LoLReview");

    /// <summary>
    /// User-owned data root. Must survive reinstall/update.
    ///
    /// <para>
    /// Intentionally still named "LoLReviewData" even after the Revu rename.
    /// This folder is AppData-hidden and never shown in UI, and it holds
    /// several large auxiliary trees (Coach sidecar Python install, clips,
    /// coach frames) that would be expensive and error-prone to relocate.
    /// The DB filename inside has been renamed to <c>revu.db</c> by
    /// <see cref="AppDataMigrator"/>.
    /// </para>
    /// </summary>
    public static string UserDataRoot => Path.Combine(LocalAppDataRoot, "LoLReviewData");

    public static string DatabasePath => Path.Combine(UserDataRoot, "revu.db");

    public static string ConfigPath => Path.Combine(UserDataRoot, "config.json");

    public static string ClipsDirectory => Path.Combine(UserDataRoot, "clips");

    public static string BackupsDirectory => Path.Combine(UserDataRoot, "backups");

    public static IEnumerable<string> EnumerateLegacyDatabasePaths()
    {
        yield return Path.Combine(InstallRoot, "data", "lol_review.db");
        yield return Path.Combine(InstallRoot, "lol_review.db");
    }

    public static IEnumerable<string> EnumerateLegacyConfigPaths()
    {
        yield return Path.Combine(InstallRoot, "data", "config.json");
        yield return Path.Combine(InstallRoot, "config.json");
    }

    public static IEnumerable<string> EnumerateLegacyBackupDirectories()
    {
        yield return Path.Combine(InstallRoot, "data", "backups");
    }

    /// <summary>
    /// Directory the sidecar writes its port+token handshake file into
    /// (<c>sidecar.json</c>). Lives beside the data root so the
    /// <c>REVU_DATA_ROOT</c> override isolates it too — a dev/e2e sidecar must
    /// never clobber the installed app's handshake.
    /// </summary>
    public static string SidecarHandshakeDirectory => Path.Combine(LocalAppDataRoot, "Revu"); // rebrand: keep (data folder)
    public static string RecordingsDirectory => Path.Combine(SidecarHandshakeDirectory, "Recordings");

    /// <summary>
    /// 3.14 narrated clips: raw voice tracks (<c>&lt;narrationId&gt;.webm</c>) written by the
    /// Electron host. The only folder a narration audio file may be deleted from.
    /// </summary>
    public static string NarrationDirectory => Path.Combine(SidecarHandshakeDirectory, "Narration");

    /// <summary>
    /// Remote clip ids still to DELETE on the share proxy (abandoned multipart uploads and
    /// deletes deferred while signed out), as <c>{ "slugs": [...] }</c>.
    /// </summary>
    public static string RemoteClipCleanupPath => Path.Combine(SidecarHandshakeDirectory, "remote-clip-cleanup.json");

    /// <summary>4.2 full-game shares that finished uploading (links, expiry), as <c>{ "version": 1, "shares": [...] }</c>.</summary>
    public static string VodSharesPath => Path.Combine(SidecarHandshakeDirectory, "vod-shares.json");

    /// <summary>Clips the AI suggested per game, and what the player did with each, as <c>{ "version": 1, "games": [...] }</c>.</summary>
    public static string AiClipsPath => Path.Combine(SidecarHandshakeDirectory, "ai-clips.json");

    /// <summary>Temporary share copies of full games while they are prepared and uploaded.</summary>
    public static string VodShareTempDirectory => Path.Combine(SidecarHandshakeDirectory, "ShareTemp");

    /// <summary>
    /// 4.4 full-game sharing as segments: cached HLS encoder self-tests and each account's measured upload speed.
    /// A cache only: deleting it costs one self-test and the 720p preselect.
    /// </summary>
    public static string VodShareMemoryPath => Path.Combine(SidecarHandshakeDirectory, "vod-share-memory.json");

    private static string GetLocalAppDataRoot()
    {
        // Dev/e2e override: point ALL app data (DB, config, clips, backups, and
        // the sidecar handshake) at a scratch root, so a genuine fresh-install
        // flow can be exercised on a developer machine without touching the real
        // %LOCALAPPDATA% data. Explicit opt-in only; never set in production.
        var overrideRoot = Environment.GetEnvironmentVariable("REVU_DATA_ROOT");
        if (!string.IsNullOrWhiteSpace(overrideRoot))
        {
            return overrideRoot;
        }

        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrEmpty(localAppData))
        {
            return localAppData;
        }

        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "AppData",
            "Local");
    }
}
