#nullable enable

namespace Revu.Sidecar;

/// <summary>
/// GET /api/ai-clips/session: the AI clips of the player's last session, for every learning objective, in
/// the order to go through them. Games are listed apart, newest first, so a recording's path appears once.
/// </summary>
/// <param name="Playing">In champ select or a game right now, so no search is running.</param>
/// <param name="Over">The player has stopped playing, as far as can be told. Until then another game may join.</param>
public sealed record AiClipSessionDto(
    IReadOnlyList<AiClipSessionGameDto> Games,
    IReadOnlyList<AiClipSessionClipDto> Clips,
    bool Playing,
    bool Over,
    string ErrorText = "");

/// <param name="EndedAt">When the game ended, in Unix seconds.</param>
/// <param name="InSession">Played in the last session. False for an older game with clips to look at or a search that stopped.</param>
/// <param name="VodPath">The recording, or null when this computer has none that can be played.</param>
/// <param name="Lost">Clips still to look at that are not listed, because the recording cannot play them.</param>
/// <param name="Search">The game's search (<see cref="AiClipStatus"/>; done also means nothing is left to look for),
/// <see cref="Soon"/>, <see cref="Missed"/>, or "" when it was never searched.</param>
public sealed record AiClipSessionGameDto(
    long GameId,
    string ChampionName,
    string EnemyChampion,
    bool Win,
    string DatePlayed,
    long EndedAt,
    bool InSession,
    string? VodPath,
    double GameTimeAtVideoStart,
    int Lost,
    string Search,
    string Reason)
{
    /// <summary>The game just ended: its recording is still being saved, and its search starts by itself after that.</summary>
    public const string Soon = "soon";
    /// <summary>The search that starts by itself never did, for example because the sign-in had run out, or it left
    /// out an objective.</summary>
    public const string Missed = "missed";
}

/// <summary>One clip, in game-clock seconds. A clip still to look at is listed only while its recording can play it.</summary>
public sealed record AiClipSessionClipDto(
    string Id,
    long GameId,
    long ObjectiveId,
    string Objective,
    int AtS,
    int StartS,
    int EndS,
    string State);
