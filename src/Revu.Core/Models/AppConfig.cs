#nullable enable

namespace Revu.Core.Models;

/// <summary>
/// Application configuration stored in %LOCALAPPDATA%\RevuData\config.json.
/// </summary>
public class AppConfig
{
    /// <summary>
    /// Legacy plaintext GitHub token field. ConfigService migrates this into
    /// protected storage and writes an empty value back to config.json.
    /// </summary>
    public string GithubToken { get; set; } = "";
    public Dictionary<string, string> Keybinds { get; set; } = new();
    public bool TiltFixMode { get; set; }
    // (AscentFolder removed with the Ascent import in 4.5: a stale ascent_folder key in
    // config.json is ignored by the deserializer; existing VOD links stay.)
    public string ClipsFolder { get; set; } = "";
    public int ClipsMaxSizeMb { get; set; } = 2048;
    /// <summary>
    /// Size limit for Revu's recordings folder in GB. 0 = no limit. After a game ends the
    /// sidecar deletes the oldest finished recordings until the folder fits
    /// (<c>RecordingStoragePruner</c>). Saved as 0 or 10..2000.
    /// </summary>
    public int RecordingsMaxSizeGb { get; set; }
    public bool BackupEnabled { get; set; }
    public string BackupFolder { get; set; } = "";
    public bool RequireReviewNotes { get; set; }
    /// <summary>Prepare a matchup journal card after each game and include it in review. Opt-in.</summary>
    public bool AutoMatchupNotesEnabled { get; set; }

    // ── Riot API proxy (Path B: session-based auth) ─────────────────
    // Session token is issued by POST /auth/verify after the user enters an
    // email, receives a magic-link email, and pastes the one-time code
    // back into the app. Stored here so the app can authenticate on restart.

    /// <summary>
    /// Legacy plaintext session bearer token. ConfigService migrates this into
    /// protected storage and writes an empty value back to config.json.
    /// </summary>
    public string RiotSessionToken { get; set; } = "";

    /// <summary>Email the user signed up with. Displayed in Settings as "Logged in as X".</summary>
    public string RiotSessionEmail { get; set; } = "";

    /// <summary>Unix seconds when the current session expires. 0 if no session.</summary>
    public long RiotSessionExpiresAt { get; set; }

    /// <summary>Riot ID in the form <c>gameName#tagLine</c>.</summary>
    public string RiotId { get; set; } = "";

    /// <summary>Platform id (na1, euw1, kr, ...). See proxy's region map for valid values.</summary>
    public string RiotRegion { get; set; } = "";

    /// <summary>Resolved PUUID for the Riot ID. Cached so we don't hit /account on every scan.</summary>
    public string RiotPuuid { get; set; } = "";

    /// <summary>
    /// User's primary role in the game. Stored in Riot's internal format so it
    /// matches LCU's <c>assignedPosition</c> verbatim: <c>TOP|JUNGLE|MIDDLE|BOTTOM|UTILITY</c>.
    /// UI-facing labels (ADC, Support) map to BOTTOM and UTILITY respectively.
    /// </summary>
    public string PrimaryRole { get; set; } = "";

    /// <summary>True if the user dismissed the onboarding flow (LCU-only mode).</summary>
    public bool OnboardingSkipped { get; set; }

    // (v2.18 BenchmarkRank removed per P-005 — the rank-benchmark feature was
    // rejected by the user. A stale benchmark_rank key in config.json is
    // ignored harmlessly by the deserializer.)

    // (SidebarAnimationEnabled removed: its Settings toggle went with the Tauri
    // shell and the rail animation it gated no longer renders. A stale
    // sidebar_animation_enabled key in config.json is ignored by the deserializer.)

    /// <summary>
    /// Minimize the window when a League game starts (the shell acts on the
    /// once-per-game gameInProgress event). Default on.
    /// </summary>
    public bool MinimizeDuringGame { get; set; } = true;

    /// <summary>
    /// v2.17.8: when true (default), the review, VOD and export surfaces include
    /// the post-game pass's automatic evidence anchors (objev:/objcrit: rows, see
    /// <c>EvidenceAutoAnchors</c>). Setting false hides those anchors from the
    /// per-game surfaces; Patterns keep counting them either way.
    /// </summary>
    public bool AutoTimelineClippingEnabled { get; set; } = true;

    /// <summary>
    /// v2.17.8: user permanently hid the VOD-viewer hint that explains the
    /// auto-clipping toggle.
    /// </summary>
    public bool AutoTimelineClippingHintDismissed { get; set; }

    /// <summary>
    /// When true, the VOD player shows an "Auto-clip objectives" button that
    /// batch-extracts a ~45s clip (30s before to 15s after) around every event
    /// tied to the user's active learning objectives. OPT-IN (default false):
    /// generating clips is ffmpeg + disk heavy, so the user turns it on
    /// deliberately. The toggle only GATES the button — nothing fires
    /// automatically. The button itself is on-demand.
    /// (Distinct from <see cref="AutoTimelineClippingEnabled"/>, which gates the
    /// automatic evidence anchors on the review, VOD and export surfaces.)
    /// </summary>
    public bool AutoClipObjectivesEnabled { get; set; }

    /// <summary>
    /// When true, the AI looks for clips as soon as a match's recording is saved. It only
    /// matters for an account the server allows to use AI clips; for anyone else nothing runs.
    /// </summary>
    public bool AiClipsAutoEnabled { get; set; } = true;

    /// <summary>
    /// First-review tutorial progress. Empty step means it has not been started.
    /// Stored in config so the guided flow survives app restarts and real game waits.
    /// </summary>
    public string FirstReviewTutorialStep { get; set; } = "";

    public bool FirstReviewTutorialCompleted { get; set; }

    public bool FirstReviewTutorialDismissed { get; set; }

    public long FirstReviewTutorialObjectiveId { get; set; }

    public long FirstReviewTutorialGameId { get; set; }

    /// <summary>
    /// v3.4: preferred main-window size, applied by the Electron host on launch and
    /// live on Settings save. "" = the built-in default (1600x1000),
    /// "maximized" = fill the screen, or "WxH" (e.g. "1920x1080") for a fixed size.
    /// Values are validated by <see cref="Services.ConfigSaveGuards.TryResolveWindowResolution"/>
    /// before they land here; the host falls back to the default for anything it can't parse.
    /// </summary>
    public string WindowResolution { get; set; } = "";

    /// <summary>
    /// Default keybind map — each action maps to a key-event string.
    /// Users can remap these in Settings.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, string> DefaultKeybinds =
        new Dictionary<string, string>
        {
            { "play_pause",    "space" },
            { "seek_fwd_5",    "Right" },
            { "seek_back_5",   "Left" },
            { "seek_fwd_2",    "Shift-Right" },
            { "seek_back_2",   "Shift-Left" },
            { "seek_fwd_10",   "Control-Right" },
            { "seek_back_10",  "Control-Left" },
            { "seek_fwd_1",    "Alt-Right" },
            { "seek_back_1",   "Alt-Left" },
            { "bookmark",      "b" },
            { "speed_up",      "bracketright" },
            { "speed_down",    "bracketleft" },
            { "clip_in",       "i" },
            { "clip_out",      "o" },
        };
}
