#nullable enable

using System.Text.Json;

namespace Revu.Sidecar;

public static class AiClipStatus
{
    public const string Queued = "queued", Running = "running", Done = "done", Failed = "failed", Cancelled = "cancelled";
    public static bool IsActive(string status) => status is Queued or Running;
}

public static class AiClipState
{
    public const string New = "new", Kept = "kept", Dropped = "dropped";
}

/// <summary>One moment the AI picked. Times are game-clock seconds; no video is cut until the player keeps it.</summary>
public sealed record AiClipSuggestion(string Id, long ObjectiveId, string Objective, int AtS, int StartS, int EndS,
    int Confidence, string State = AiClipState.New, long? BookmarkId = null);

/// <summary>The last search of one game, and every suggestion it still holds.</summary>
/// <param name="ObjectiveId">The objective being searched, or the last one that was.</param>
/// <param name="Todo">Objectives this search still has to go through, the current one first.</param>
/// <param name="Searched">Objectives this game has been searched for.</param>
/// <param name="StatusAt">When the status last changed; a decision on a clip leaves it alone. 0 when it was never noted.</param>
/// <param name="MarkedReviewed">What going through every clip did to the game: true marked it reviewed, false found it
/// reviewed already, null means it has not happened yet (or was taken back).</param>
public sealed record AiClipGame(long GameId, long ObjectiveId, string Objective, string Status, string Reason,
    int Attempts, long UpdatedAt, IReadOnlyList<AiClipSuggestion> Clips,
    IReadOnlyList<long>? Todo = null, IReadOnlyList<long>? Searched = null, long StatusAt = 0, bool? MarkedReviewed = null)
{
    // 4.9.0 searched one objective per game and stored neither list.
    public IReadOnlyList<long> Remaining() => Todo ?? (AiClipStatus.IsActive(Status) ? [ObjectiveId] : []);
    public IReadOnlyList<long> Finished() => Searched ?? (Status == AiClipStatus.Done ? [ObjectiveId] : []);

    /// <summary>The player decided on every clip, and no search is about to add more.</summary>
    public bool WentThrough() => Clips.Count > 0 && !AiClipStatus.IsActive(Status) && Clips.All(c => c.State != AiClipState.New);
}

/// <summary>
/// AI clip suggestions per game, persisted at <c>AppDataPaths.AiClipsPath</c>. Same pattern as
/// <see cref="VodShareStore"/>: a lock, load-modify-save, an atomic write, and an unreadable file
/// starts empty with a warning. What the player kept and dropped stays here, so another search
/// never offers the same moment twice.
/// </summary>
public sealed class AiClipStore(string path, ILogger<AiClipStore> logger, Func<long>? now = null)
{
    private const int MaxGames = 500;
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private readonly Func<long> _now = now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeSeconds());
    private readonly object _gate = new();

    public AiClipGame? Get(long gameId)
    {
        lock (_gate) return Load().Find(g => g.GameId == gameId);
    }

    public IReadOnlyList<AiClipGame> Snapshot()
    {
        lock (_gate) return Load();
    }

    /// <summary>Change one game's record. <paramref name="change"/> gets null when there is none and
    /// may return null to leave the file as it is. Returns the record afterwards.</summary>
    public AiClipGame? Update(long gameId, Func<AiClipGame?, AiClipGame?> change)
    {
        lock (_gate)
        {
            var games = Load();
            var before = games.Find(g => g.GameId == gameId);
            var after = change(before);
            if (after is null) return before;
            var now = _now();
            after = after with { UpdatedAt = now, StatusAt = before?.Status == after.Status ? before.StatusAt : now };
            games.RemoveAll(g => g.GameId == gameId);
            games.Add(after);
            Save([.. games.OrderByDescending(g => g.UpdatedAt).Take(MaxGames)]);
            return after;
        }
    }

    public AiClipSuggestion? SetState(long gameId, string clipId, string state, long? bookmarkId)
    {
        var game = Update(gameId, g => g is null ? null : g with
        {
            Clips = [.. g.Clips.Select(c => c.Id == clipId ? c with { State = state, BookmarkId = bookmarkId } : c)],
        });
        return game?.Clips.FirstOrDefault(c => c.Id == clipId);
    }

    /// <summary>Notes what became of the game's review. That is no activity of the player's, so the record keeps
    /// its times and its place in the file.</summary>
    public void SetMarkedReviewed(long gameId, bool? marked)
    {
        lock (_gate)
        {
            var games = Load();
            var at = games.FindIndex(g => g.GameId == gameId);
            if (at < 0 || games[at].MarkedReviewed == marked) return;
            games[at] = games[at] with { MarkedReviewed = marked };
            Save(games);
        }
    }

    private List<AiClipGame> Load()
    {
        try
        {
            if (!File.Exists(path)) return [];
            var file = JsonSerializer.Deserialize<StoreFile>(File.ReadAllText(path), Json);
            return [.. (file?.Games ?? []).Where(g => g is { GameId: > 0, Clips: not null })];
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or NotSupportedException)
        {
            logger.LogWarning(ex, "AI clip file unreadable; starting empty");
            return [];
        }
    }

    private void Save(List<AiClipGame> games)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var temp = path + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(new StoreFile(1, games), Json));
            File.Move(temp, path, overwrite: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            logger.LogWarning(ex, "AI clip file could not be saved");
        }
    }

    private sealed record StoreFile(int Version, List<AiClipGame> Games);
}
