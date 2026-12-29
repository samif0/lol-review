#nullable enable

namespace Revu.Core.Data.Repositories;

/// <summary>Progression level info for an objective.</summary>
public sealed record ObjectiveLevelInfo(
    string LevelName,
    int LevelIndex,
    int Score,
    int GameCount,
    double Progress,
    int? NextThreshold,
    bool CanComplete,
    bool SuggestComplete);

/// <summary>
/// v2.18 (schema v6 build): the active objective with the lowest executable-
/// criteria hit rate — the "lowest adherence" seed for the pre-game intent
/// card. Evaluated counts only games where the criterion actually ran.
/// </summary>
public sealed record ObjectiveAdherenceSummary(
    long ObjectiveId,
    string Title,
    string CompletionCriteria,
    int Hits,
    int Evaluated);

/// <summary>CRUD + scoring for the objectives and game_objectives tables.</summary>
public interface IObjectivesRepository
{
    Task<long> CreateAsync(string title, string skillArea = "", string type = "primary",
        string completionCriteria = "", string description = "", string phase = ObjectivePhases.InGame);

    /// <summary>
    /// v2.15.0 multi-phase create. At least one of practicePre/In/Post must be true.
    /// The legacy single <c>phase</c> column gets set to whichever of the three is
    /// checked first (pre→in→post) for backwards-compatibility with callers that
    /// still read it.
    /// </summary>
    Task<long> CreateWithPhasesAsync(string title, string skillArea, string type,
        string completionCriteria, string description,
        bool practicePre, bool practiceIn, bool practicePost);

    /// <summary>
    /// v2.17.7: create with an explicit <paramref name="targetGameCount"/> so
    /// mini objectives can declare their game-batch horizon up front. Use 0
    /// for primary (no target).
    /// </summary>
    Task<long> CreateWithPhasesAndTargetAsync(string title, string skillArea, string type,
        string completionCriteria, string description,
        bool practicePre, bool practiceIn, bool practicePost,
        int targetGameCount,
        DbWriteSession? session = null);

    /// <summary>
    /// v2.17.7: update the target game count for an existing objective. Pass 0
    /// to clear (e.g. converting a mini back to primary).
    /// </summary>
    Task UpdateTargetGameCountAsync(long objectiveId, int targetGameCount, DbWriteSession? session = null);

    /// <summary>
    /// v2.18 (F2): set the game-phase focus used to match auto-clips to this
    /// objective. '' = auto-infer from title.
    /// </summary>
    Task UpdateFocusPhaseAsync(long objectiveId, string focusPhase, DbWriteSession? session = null);

    /// <summary>
    /// v2.18 (schema v5): set or clear the structured criterion
    /// (metric key + comparator + threshold). Empty metric clears it.
    /// </summary>
    Task UpdateCriteriaAsync(long objectiveId, string criteriaMetric, string criteriaOp, double criteriaValue,
        DbWriteSession? session = null);

    /// <summary>
    /// v2.18 (schema v5): stamp the structured-criterion pass/fail outcome on
    /// an existing game_objectives row.
    /// </summary>
    Task SetCriteriaMetAsync(long gameId, long objectiveId, bool met, DbWriteSession? session = null);

    /// <summary>
    /// v2.18 (schema v5): (hits, evaluated) criteria outcomes for an objective
    /// across visible games. Evaluated counts only games where the criterion ran.
    /// </summary>
    Task<(int Hits, int Evaluated)> GetCriteriaHitRateAsync(long objectiveId);

    /// <summary>
    /// P-037: mastery signal for an objective — whether per-game success held
    /// over a horizon (distinct from the attendance/clipping score). Success =
    /// criteria_met=1 (structured) or practiced=1 (free-text). One-way ratchet:
    /// callers OR the result's Met with the already-complete state.
    /// </summary>
    Task<ObjectiveMastery> GetMasteryAsync(long objectiveId, bool hasStructuredCriteria);

    /// <summary>
    /// v2.18 (schema v6 build): the active objective with the lowest criteria
    /// hit rate, for the intent card's LOWEST ADHERENCE chip. Data-gated:
    /// returns null until at least <paramref name="minEvaluatedTotal"/>
    /// evaluated rows exist across active objectives (digest 2026-06-11-2),
    /// and an objective needs ≥3 evaluated games to qualify so one bad game
    /// can't define "lowest".
    /// </summary>
    Task<ObjectiveAdherenceSummary?> GetLowestCriteriaAdherenceAsync(int minEvaluatedTotal = 10);

    /// <summary>
    /// v2.17.7: archive any active mini objectives whose <c>game_count</c> has
    /// reached <c>target_game_count</c>. Returns the ids of objectives that
    /// were archived so the caller can surface a "focus complete" toast.
    /// </summary>
    Task<IReadOnlyList<long>> ArchiveCompletedMiniObjectivesAsync();

    Task<IReadOnlyList<ObjectiveSummary>> GetAllAsync();

    Task<IReadOnlyList<ObjectiveSummary>> GetActiveAsync();

    /// <summary>
    /// v2.15.0: return all active objectives whose <c>practice_&lt;phase&gt;</c>
    /// bool is set. <paramref name="phase"/> is "pregame" / "ingame" / "postgame".
    ///
    /// When <paramref name="championName"/> is non-null, filters out objectives
    /// that have an entry in <c>objective_champions</c> that doesn't match the
    /// given champion. Objectives with zero champion rows apply to everyone and
    /// always pass. When <paramref name="championName"/> is null, champion
    /// filtering is skipped entirely.
    /// </summary>
    Task<IReadOnlyList<ObjectiveSummary>> GetActiveByPhaseAsync(string phase, string? championName = null);

    /// <summary>
    /// Every active objective that applies to <paramref name="championName"/>, whatever phase it is
    /// practiced in. Champion rule as in <see cref="GetActiveByPhaseAsync"/>.
    /// </summary>
    Task<IReadOnlyList<ObjectiveSummary>> GetActiveForChampionAsync(string? championName);

    // ── v2.15.0 champion gating ─────────────────────────────────────

    /// <summary>List champions the objective is scoped to. Empty list = all champions.</summary>
    Task<IReadOnlyList<string>> GetChampionsForObjectiveAsync(long objectiveId);

    /// <summary>
    /// Replace the champion set for an objective with the provided list. Pass
    /// an empty list to clear (objective applies to all champions). Diff-save
    /// under the hood so we don't churn rows that are already present.
    /// </summary>
    Task SetChampionsForObjectiveAsync(long objectiveId, IReadOnlyList<string> champions,
        DbWriteSession? session = null);

    // ── v3.0.15 event-token gating (objective_event_types) ──────────────

    /// <summary>List the trackable event tokens this objective is tied to (raw event
    /// types, SPELL_* spells, or TEAMFIGHT). Empty list = tracks no events.</summary>
    Task<IReadOnlyList<string>> GetEventTokensForObjectiveAsync(long objectiveId);

    /// <summary>Replace the objective's tied event tokens with the provided list
    /// (empty clears). Only recognized tokens persist; diff-save under the hood.</summary>
    Task SetEventTokensForObjectiveAsync(long objectiveId, IReadOnlyList<string> tokens,
        DbWriteSession? session = null);

    /// <summary>Every (token, objectiveId, title) tie for ACTIVE objectives — the VOD
    /// timeline reads this to light up objective-tied events on the priority lane.</summary>
    Task<IReadOnlyList<(string Token, long ObjectiveId, string Title)>> GetActiveObjectiveEventTokensAsync();

    /// <summary>
    /// Distinct champion names from the user's captured games, newest first.
    /// Used to prime the champion picker UI with champs the user actually plays.
    /// </summary>
    Task<IReadOnlyList<string>> GetPlayedChampionsAsync(int limit = 30);

    Task<ObjectiveSummary?> GetPriorityAsync();

    Task<ObjectiveSummary?> GetAsync(long objectiveId);

    Task SetPriorityAsync(long objectiveId);

    Task UpdateScoreAsync(long objectiveId, bool win);

    Task MarkCompleteAsync(long objectiveId);

    Task UpdateAsync(long objectiveId, string title, string skillArea = "", string type = "primary",
        string completionCriteria = "", string description = "", string phase = ObjectivePhases.InGame);

    /// <summary>v2.15.0 multi-phase update. Mirrors <see cref="CreateWithPhasesAsync"/>.</summary>
    Task UpdateWithPhasesAsync(long objectiveId, string title, string skillArea, string type,
        string completionCriteria, string description,
        bool practicePre, bool practiceIn, bool practicePost,
        DbWriteSession? session = null);

    Task UpdatePhaseAsync(long objectiveId, string phase);

    /// <summary>v2.15.0: update just the three practice bools without touching title/desc/etc.</summary>
    Task UpdatePracticePhasesAsync(long objectiveId, bool practicePre, bool practiceIn, bool practicePost);

    Task DeleteAsync(long objectiveId);

    Task RecordGameAsync(long gameId, long objectiveId, bool practiced, string executionNote = "",
        DbWriteSession? session = null);

    Task<IReadOnlyList<GameObjectiveRecord>> GetGameObjectivesAsync(long gameId);

    /// <summary>Every game's linked objectives in one read (the full review export), keyed by
    /// game id, each list in <see cref="GetGameObjectivesAsync"/> order.</summary>
    Task<IReadOnlyDictionary<long, IReadOnlyList<GameObjectiveRecord>>> GetAllGameObjectivesAsync();

    Task<IReadOnlySet<long>> GetGamesWithPracticedObjectivesAsync(IReadOnlyCollection<long> gameIds);

    Task<IReadOnlyList<ObjectiveGameEntry>> GetGamesForObjectiveAsync(long objectiveId);

    /// <summary>
    /// Return cumulative score values per game, oldest first, capped at the last <paramref name="limit"/> games.
    /// Used to render the sparkline trend on the objective card.
    /// </summary>
    Task<IReadOnlyList<int>> GetScoreHistoryAsync(long objectiveId, int limit = 20);

    /// <summary>Return progression display info for a score + game count.</summary>
    static ObjectiveLevelInfo GetLevelInfo(int score, int gameCount)
    {
        ReadOnlySpan<(int Threshold, string Name)> levels =
        [
            (0, "Exploring"),
            (15, "Drilling"),
            (30, "Ingraining"),
            (50, "Ready"),
        ];

        int levelIdx = 0;
        for (int i = 0; i < levels.Length; i++)
        {
            if (score >= levels[i].Threshold)
                levelIdx = i;
        }

        string levelName = levels[levelIdx].Name;

        int? nextThreshold = levelIdx + 1 < levels.Length
            ? levels[levelIdx + 1].Threshold
            : null;

        // Overall progress across the whole 0 -> "Ready" arc, not per-stage.
        // Score of 50 (the highest named threshold) = 100%. This lets the UI
        // render a single continuous ring that fills as the user advances
        // through all stages, with the accent color shifting at each
        // boundary via LevelIndex.
        const int readyThreshold = 50;
        double progress = Math.Clamp((double)score / readyThreshold, 0.0, 1.0);

        return new ObjectiveLevelInfo(
            LevelName: levelName,
            LevelIndex: levelIdx,
            Score: score,
            GameCount: gameCount,
            Progress: progress,
            NextThreshold: nextThreshold,
            CanComplete: score >= readyThreshold,
            SuggestComplete: score >= readyThreshold);
    }
}
