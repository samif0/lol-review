#nullable enable

using System.Text.Json;

namespace Revu.Sidecar;

public static partial class SidecarEndpoints
{
    // AI clip finding. Token-gated like every /api route, and absent from IsolatedHostPolicy, so an
    // isolated host denies all of them. Refusals are 200 { ok: false, error: code }; the page words them.
    private static void MapAiClips(WebApplication app, JsonSerializerOptions jsonOptions)
    {
        // GET /api/ai-clips/status?gameId=N: whether this account may use it, and the game's search. gameId 0 = access only.
        app.MapGet("/api/ai-clips/status", async (long gameId, AiClipWorker worker, CancellationToken ct) =>
        {
            try { return Results.Json(await worker.GetStatusAsync(gameId, ct), jsonOptions); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return Results.StatusCode(499); }
        });

        // GET /api/ai-clips/session: every clip of the last session's games, for all objectives, in order.
        app.MapGet("/api/ai-clips/session", async (AiClipSessionReader reader, CancellationToken ct) =>
        {
            try { return Results.Json(await reader.ReadAsync(ct), jsonOptions); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return Results.StatusCode(499); }
        });

        // POST /api/ai-clips/find { gameId, objectiveId? }: queues a search and returns at once.
        app.MapPost("/api/ai-clips/find", async (AiClipsFindBody body, AiClipWorker worker, CancellationToken ct) =>
            body is null || body.GameId <= 0
                ? Results.BadRequest(new { error = "gameId required" })
                : Results.Json(await worker.FindAsync(body.GameId, body.ObjectiveId, ct), jsonOptions));

        // POST /api/ai-clips/cancel { gameId }
        app.MapPost("/api/ai-clips/cancel", (AiClipsGameBody body, AiClipWorker worker) =>
            body is null || body.GameId <= 0
                ? Results.BadRequest(new { error = "gameId required" })
                : Results.Json(new { ok = true, cancelled = worker.Cancel(body.GameId) }, jsonOptions));

        // POST /api/ai-clips/keep { gameId, clipId, note? }: cuts the clip and saves it with the note.
        app.MapPost("/api/ai-clips/keep", async (AiClipsKeepBody body, AiClipWorker worker, CancellationToken ct) =>
        {
            if (body is null || body.GameId <= 0 || string.IsNullOrWhiteSpace(body.ClipId))
                return Results.BadRequest(new { error = "gameId and clipId required" });
            try { return Results.Json(await worker.KeepAsync(body.GameId, body.ClipId, body.Note ?? "", ct), jsonOptions); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return Results.StatusCode(499); }
        });

        // POST /api/ai-clips/drop { gameId, clipId, dropped }: dropped false brings it back.
        app.MapPost("/api/ai-clips/drop", async (AiClipsDropBody body, AiClipWorker worker) =>
            body is null || body.GameId <= 0 || string.IsNullOrWhiteSpace(body.ClipId)
                ? Results.BadRequest(new { error = "gameId and clipId required" })
                : Results.Json(await worker.DropAsync(body.GameId, body.ClipId, body.Dropped), jsonOptions));
    }
}
