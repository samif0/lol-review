#nullable enable

using Revu.Core.Models;

namespace Revu.Core.Services;

/// <summary>
/// Read/write application configuration stored in %LOCALAPPDATA%\RevuData\config.json.
/// Ported from Python config.py.
/// </summary>
public interface IConfigService
{
    /// <summary>
    /// Load config from disk. Defaults only when config.json does not exist; a file
    /// that exists but cannot be read throws <see cref="ConfigUnreadableException"/>
    /// rather than being replaced by defaults.
    /// </summary>
    Task<AppConfig> LoadAsync();

    /// <summary>Persist the full config to disk.</summary>
    Task SaveAsync(AppConfig config);

    /// <summary>
    /// Load, change and save as one step, so concurrent writers cannot lose each
    /// other's update. <paramref name="mutate"/> edits the loaded config and returns
    /// false to leave the file untouched. Returns whether a save happened.
    /// <see cref="ConfigService"/> holds one lock across all three steps; this default
    /// serves simple in-memory implementations.
    /// </summary>
    async Task<bool> UpdateAsync(Func<AppConfig, bool> mutate)
    {
        var config = await LoadAsync().ConfigureAwait(false);
        if (!mutate(config)) return false;
        await SaveAsync(config).ConfigureAwait(false);
        return true;
    }

    /// <summary>
    /// Explicitly clear the Riot session (token + email + expiry) — the ONLY path
    /// that wipes the stored session. A normal <see cref="SaveAsync"/> with an empty
    /// token / zero expiry now PRESERVES the stored session (it treats "empty" as
    /// "this writer didn't touch the session"), so deliberate sign-out goes through
    /// here. Used by POST /api/auth/logout and the guarded clear-partial path.
    /// </summary>
    Task ClearSessionAsync();

    // ── Convenience properties ──────────────────────────────────────

    bool TiltFixEnabled { get; }
    string ClipsFolder { get; }
    int ClipsMaxSizeMb { get; }
    bool BackupEnabled { get; }
    string BackupFolder { get; }
    Dictionary<string, string> Keybinds { get; }

    // Riot proxy session (from Path B login flow)
    string RiotSessionToken { get; }
    string RiotSessionEmail { get; }
    long RiotSessionExpiresAt { get; }
    string RiotId { get; }
    string RiotRegion { get; }
    string RiotPuuid { get; }
    string PrimaryRole { get; }
    bool OnboardingSkipped { get; }
    bool MinimizeDuringGame { get; }

    /// <summary>v2.17.8: auto-fill Timeline Inbox from derived game events.</summary>
    bool AutoTimelineClippingEnabled { get; }

    /// <summary>v2.17.8: user permanently hid the VOD-viewer hint about the toggle.</summary>
    bool AutoTimelineClippingHintDismissed { get; }

    /// <summary>When true, the VOD player offers the on-demand "Auto-clip objectives" button.</summary>
    bool AutoClipObjectivesEnabled { get; }

    /// <summary>When true, an allowed account's new recordings are searched for clips by the AI.</summary>
    bool AiClipsAutoEnabled { get; }

    // ── Derived helpers ─────────────────────────────────────────────

    /// <summary>True if onboarding should NOT be shown at startup.</summary>
    bool OnboardingComplete { get; }

    /// <summary>True if the user has an unexpired session token.</summary>
    bool HasValidRiotSession { get; }

    /// <summary>True when logged in AND Riot ID + region are set (enables backfill).</summary>
    bool RiotProxyEnabled { get; }

    /// <summary>
    /// Return the full keybind map, merging saved values with defaults
    /// for any missing keys.
    /// </summary>
    Dictionary<string, string> GetKeybinds();

    // ── Keybind metadata ────────────────────────────────────────────

    /// <summary>Default keybind assignments.</summary>
    static readonly IReadOnlyDictionary<string, string> DefaultKeybinds = AppConfig.DefaultKeybinds;

    /// <summary>Human-readable labels for keybind actions.</summary>
    static readonly IReadOnlyDictionary<string, string> KeybindLabels =
        new Dictionary<string, string>
        {
            { "play_pause",    "Play / Pause" },
            { "seek_fwd_5",    "Forward 5s" },
            { "seek_back_5",   "Back 5s" },
            { "seek_fwd_2",    "Forward 2s" },
            { "seek_back_2",   "Back 2s" },
            { "seek_fwd_10",   "Forward 10s" },
            { "seek_back_10",  "Back 10s" },
            { "seek_fwd_1",    "Forward 1s" },
            { "seek_back_1",   "Back 1s" },
            { "bookmark",      "Bookmark" },
            { "speed_up",      "Speed Up" },
            { "speed_down",    "Speed Down" },
            { "clip_in",       "Clip In" },
            { "clip_out",      "Clip Out" },
        };
}

/// <summary>
/// config.json exists but could not be read, even after brief retries. Nothing was loaded
/// and nothing was written. Separate from other IO failures so callers can tell "your
/// settings could not be read" apart from a failed save.
/// </summary>
public sealed class ConfigUnreadableException : IOException
{
    public ConfigUnreadableException(string message, Exception inner) : base(message, inner)
    {
    }
}
