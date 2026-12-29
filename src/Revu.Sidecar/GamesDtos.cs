#nullable enable

namespace Revu.Sidecar;

// ─────────────────────────────────────────────────────────────────────────────
// Response DTOs for GET /api/games (the History page).
//
// Same conventions as Dtos.cs: PascalCase here, camelCase on the wire (the
// serializer in Program.cs uses JsonNamingPolicy.CamelCase). NO SolidColorBrush
// — every color is a plain *Hex string the desktop renderer resolves itself.
//
// V1 paging: the endpoint returns the FIRST page (30 rows) plus totalCount and
// hasMore. Server-side paging beyond page 0 is a TODO (see GamesSnapshotBuilder).
// ─────────────────────────────────────────────────────────────────────────────

/// <summary>Top-level games-workspace snapshot returned by GET /api/games.</summary>
public sealed record GamesDto(
    string GeneratedAt,
    // Active view echoed back: "queue" | "today" | "history" | "vod" (mirrors
    // the ?view= request; unknown/missing → "queue").
    string View,
    // Per-view heading, e.g. "Review Queue" / "Today" / "History" / "VOD Review".
    string Heading,
    // Zero-based History page (offset = Page * PageSize). 0 for the other views.
    int Page,
    int PageSize,
    // Rows actually returned in this page (<= PageSize).
    int ReturnedCount,
    // History: total ranked/normal games across all pages. Queue/Today/VOD:
    // the returned count (those views are single-shot, no further pages).
    int TotalCount,
    // Display string, e.g. "42 games" / "1 game".
    string CountText,
    // True only for History when more pages remain; always false for the
    // single-shot Queue/Today/VOD views (mirrors ApplyViewCopy).
    bool HasMore,
    bool IsEmpty,
    string EmptyMessage,
    IReadOnlyList<GamesRowDto> Items,
    // The stat strip's numbers for the whole selected view (History: every
    // visible game, not just the loaded pages). Remakes are never counted.
    // Null when the view could not be loaded.
    GamesTotalsDto? Totals = null,
    // Set when the view could not be read: the page shows an error, never the
    // "no games" empty state (Items is then empty or partial).
    string? ErrorText = null);

/// <summary>Counted games, wins, reviewed and skipped games for one Match library view.
/// A skipped game left the review queue without a review, so it is never also reviewed.</summary>
public sealed record GamesTotalsDto(int Games, int Wins, int Reviewed, int Skipped = 0);

/// <summary>
/// One history game row. Mirrors the dashboard's GameDisplayItemDto (same
/// flattened, display-ready fields + precomputed format strings — KdaText,
/// StatsLine WITHOUT vision, MetaLine) and adds the History-specific
/// enrichment state (VOD availability + objective tagging) and a stable
/// <see cref="Action"/> token. Emits only *Hex color strings, never brushes.
/// </summary>
public sealed record GamesRowDto(
    long GameId,
    string ChampionName,
    string EnemyChampion,
    string GameRole,
    bool Win,
    string WinLossText,
    int Kills,
    int Deaths,
    int Assists,
    double KdaRatio,
    string KdaText,
    string KdaRatioText,
    int CsTotal,
    double CsPerMin,
    int VisionScore,
    int TotalDamageToChampions,
    string Duration,
    string DatePlayed,
    string GameMode,
    string WinLossColorHex,
    string BorderColorHex,
    bool HasReview,
    string DamageText,
    // Stats line WITHOUT vision: "CS NNN (X.X/m)  ·  NNk dmg".
    string StatsLine,
    // Meta line: "GAMEMODE  ·  DATE  ·  DURATION".
    string MetaLine,
    // ── History enrichment (mirror GamesViewModel.EnrichRowsAsync) ──────────
    // True when a VOD file is linked AND exists on disk.
    bool HasVod,
    // True when a VOD is linked AND has at least one timestamped bookmark. False
    // for a VOD-linked-but-never-annotated recording (and for no-VOD rows). Lets
    // the frontend flag un-annotated recordings alongside VodStateText.
    bool HasNotes,
    bool ObjectivePracticed,
    bool HasObjectiveEvidence,
    // "Evidence tagged" / "VOD evidence pending" / "Objective practiced" / "No objective tag".
    string ObjectiveStateText,
    // "Reviewed" / "Skipped" / "Unreviewed".
    string ReviewStateText,
    // "VOD linked" / "VOD linked - no notes" / "No VOD".
    string VodStateText,
    // Inline button label: "Watch VOD" / "Open" / "Review" (VOD wins, v2.17.8).
    string PrimaryAction,
    // Row-body click token the desktop shell maps to navigation. "open_review".
    string Action,
    // 3.14.1: a remake (League early surrender). WinLossText reads "Remake"; the row is
    // still reviewable but never counted (rules, stats, review queue).
    bool IsRemake = false,
    // The player skipped this game's review: it left the review queue without a
    // review (HasReview stays false) and can be unskipped or still reviewed.
    bool IsSkipped = false,
    // The review has a written takeaway (review notes, or the older focus next). A game
    // can be reviewed without one, for example by going through its AI clips.
    bool HasTakeaway = false);
