#nullable enable

namespace Revu.Core.Lcu;

/// <summary>Current LCU session identity; the current match is never populated from match history. Match history can
/// only confirm the end of the match read last, when the client left it without a post-game phase.
/// <paramref name="LastEndedGameLengthSeconds"/> is the length League gives for the ended match. It comes with that
/// match's stats, so it can follow the end by some seconds.</summary>
public sealed record RecordingGameContext(long? GameId, bool IsGameInProgress, double? GameTimeSeconds,
    long? LastEndedGameId = null, DateTimeOffset? ObservedAt = null,
    double? LastEndedGameTimeSeconds = null, DateTimeOffset? LastEndedObservedAt = null,
    DateTimeOffset? LastEndedConfirmedAt = null, int? QueueId = null, string? Phase = null,
    int? LastEndedGameLengthSeconds = null)
{
    public static RecordingGameContext Idle { get; } = new(null, false, null);
}
