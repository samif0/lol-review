#nullable enable

using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace Revu.Core.Services;

/// <summary>Why a clip-finding request got no answer; the value is also the code the UI words.</summary>
public enum AiClipErrorKind
{
    /// <summary>401: the session is missing or expired.</summary>
    NeedsLogin,
    /// <summary>403: this account may not use it.</summary>
    NotAllowed,
    /// <summary>429 ai_clips_quota: the daily limit is used up.</summary>
    Quota,
    /// <summary>429 rate_limited, 503 ai_clips_busy, other 5xx, timeout or network: worth retrying.</summary>
    Busy,
    /// <summary>404 (a server without the routes) or 503 ai_clips_unavailable (switched off).</summary>
    Unavailable,
    /// <summary>422: these frames got no usable answer; the rest of the search can go on.</summary>
    NoAnswer,
    /// <summary>Anything else.</summary>
    Failed,
}

public sealed class AiClipException(AiClipErrorKind kind, string message, Exception? inner = null) : Exception(message, inner)
{
    public AiClipErrorKind Kind { get; } = kind;
}

public sealed record AiClipAccess(bool Allowed, bool On);

/// <summary>What to look for and where. <see cref="Visible"/> is false when no recording could show the
/// objective; <see cref="TooShort"/> when the game ended before the part it is about.</summary>
public sealed record AiClipPlan(bool Visible, bool TooShort = false, string WhatCounts = "", int StartS = 0,
    int EndS = 0, int EveryS = 0, string Order = "best", int MaxClips = 0);

/// <summary>What every scan and look says about the player and the objective.</summary>
public sealed record AiClipGoal(string Objective, string WhatCounts, string Champion, string Role, string Order);

/// <summary>One still: game-clock seconds and JPEG bytes.</summary>
public sealed record AiClipFrame(double Time, byte[] Jpeg);

/// <summary>A kill, death or assist from the game's own events, as a hint.</summary>
public sealed record AiClipEvent(int T, string Kind);

public sealed record AiClipVerdict(bool Shows, int Confidence, double At);

/// <summary>Client for the proxy's <c>/ai-clips</c> routes. The prompts and the model live on the server.</summary>
public interface IAiClipClient
{
    Task<AiClipAccess> GetAccessAsync(string token, CancellationToken ct);
    Task<AiClipPlan> PlanAsync(string objective, string details, string role, int durationS, string token, CancellationToken ct);
    /// <summary>Game-clock seconds of the moments worth a closer look.</summary>
    Task<IReadOnlyList<double>> ScanAsync(AiClipGoal goal, IReadOnlyList<AiClipFrame> frames,
        IReadOnlyList<AiClipEvent> events, string token, CancellationToken ct);
    Task<AiClipVerdict> LookAsync(AiClipGoal goal, double at, IReadOnlyList<AiClipFrame> frames, string token, CancellationToken ct);
}

public sealed class AiClipClient : IAiClipClient
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
    private static readonly TimeSpan StatusTimeout = TimeSpan.FromSeconds(10);
    // The server gives up on its own call after 150 s and may try it twice.
    private static readonly TimeSpan AskTimeout = TimeSpan.FromSeconds(330);

    private readonly HttpClient _http;
    private readonly ILogger<AiClipClient> _logger;
    private readonly string _baseUrl;

    public AiClipClient(HttpClient http, ILogger<AiClipClient> logger) : this(http, logger, RiotProxyEndpoint.BaseUrl) { }

    internal AiClipClient(HttpClient http, ILogger<AiClipClient> logger, string baseUrl)
    {
        _http = http;
        _logger = logger;
        _baseUrl = baseUrl.TrimEnd('/');
    }

    public async Task<AiClipAccess> GetAccessAsync(string token, CancellationToken ct)
    {
        try
        {
            return await SendAsync<AiClipAccess>(HttpMethod.Get, "status", null, token, StatusTimeout, ct).ConfigureAwait(false);
        }
        catch (AiClipException ex) when (ex.Kind is AiClipErrorKind.Unavailable or AiClipErrorKind.NotAllowed)
        {
            return new AiClipAccess(false, false); // a server without the routes
        }
    }

    public Task<AiClipPlan> PlanAsync(string objective, string details, string role, int durationS, string token, CancellationToken ct) =>
        SendAsync<AiClipPlan>(HttpMethod.Post, "plan",
            JsonContent.Create(new { Objective = objective, Details = details, Role = role, DurationS = durationS }, options: Json),
            token, AskTimeout, ct);

    public async Task<IReadOnlyList<double>> ScanAsync(AiClipGoal goal, IReadOnlyList<AiClipFrame> frames,
        IReadOnlyList<AiClipEvent> events, string token, CancellationToken ct)
    {
        var body = Body(new { goal.Objective, goal.WhatCounts, goal.Champion, goal.Role, goal.Order, Times = Times(frames), Events = events }, frames);
        var reply = await SendAsync<ScanReply>(HttpMethod.Post, "scan", body, token, AskTimeout, ct).ConfigureAwait(false);
        return reply.Moments ?? [];
    }

    public Task<AiClipVerdict> LookAsync(AiClipGoal goal, double at, IReadOnlyList<AiClipFrame> frames, string token, CancellationToken ct) =>
        SendAsync<AiClipVerdict>(HttpMethod.Post, "look",
            Body(new { goal.Objective, goal.WhatCounts, goal.Champion, goal.Role, goal.Order, Times = Times(frames), At = at }, frames),
            token, AskTimeout, ct);

    private sealed record ScanReply(List<double>? Moments);
    private sealed record ErrorReply(string? Error);

    private static double[] Times(IReadOnlyList<AiClipFrame> frames) => [.. frames.Select(f => Math.Round(f.Time, 2))];

    /// <summary>A JSON header line, then one base64 JPEG per line, in the order of its times.</summary>
    private static HttpContent Body<T>(T header, IReadOnlyList<AiClipFrame> frames)
    {
        var text = new StringBuilder(JsonSerializer.Serialize(header, Json));
        foreach (var frame in frames) text.Append('\n').Append(Convert.ToBase64String(frame.Jpeg));
        return new StringContent(text.ToString(), Encoding.UTF8, "text/plain");
    }

    private async Task<T> SendAsync<T>(HttpMethod method, string route, HttpContent? content, string token,
        TimeSpan limit, CancellationToken ct) where T : class
    {
        using var request = new HttpRequestMessage(method, $"{_baseUrl}/ai-clips/{route}") { Content = content };
        if (string.IsNullOrWhiteSpace(token)) throw new AiClipException(AiClipErrorKind.NeedsLogin, "Not signed in.");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        // The server insists on a Content-Length, never a chunked body.
        if (content is not null) await content.LoadIntoBufferAsync().ConfigureAwait(false);

        using var timeout = new CancellationTokenSource(limit);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        try
        {
            using var response = await _http.SendAsync(request, linked.Token).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) throw await ErrorAsync(response, linked.Token).ConfigureAwait(false);
            return await response.Content.ReadFromJsonAsync<T>(Json, linked.Token).ConfigureAwait(false)
                ?? throw new AiClipException(AiClipErrorKind.Failed, "Empty answer.");
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (OperationCanceledException ex) { throw new AiClipException(AiClipErrorKind.Busy, "Timed out.", ex); }
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        {
            _logger.LogDebug(ex, "AI clips {Route} could not reach the server", route);
            throw new AiClipException(AiClipErrorKind.Busy, "Could not reach the server.", ex);
        }
        catch (Exception ex) when (ex is JsonException or NotSupportedException)
        {
            throw new AiClipException(AiClipErrorKind.Failed, "Unexpected answer.", ex);
        }
    }

    private static async Task<AiClipException> ErrorAsync(HttpResponseMessage response, CancellationToken ct)
    {
        string? code = null;
        try { code = (await response.Content.ReadFromJsonAsync<ErrorReply>(Json, ct).ConfigureAwait(false))?.Error; }
        catch (Exception ex) when (ex is JsonException or NotSupportedException) { /* not our JSON */ }
        var kind = response.StatusCode switch
        {
            HttpStatusCode.Unauthorized => AiClipErrorKind.NeedsLogin,
            HttpStatusCode.Forbidden => AiClipErrorKind.NotAllowed,
            HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed => AiClipErrorKind.Unavailable,
            HttpStatusCode.UnprocessableEntity => AiClipErrorKind.NoAnswer,
            HttpStatusCode.TooManyRequests => code == "ai_clips_quota" ? AiClipErrorKind.Quota : AiClipErrorKind.Busy,
            _ when code == "ai_clips_unavailable" => AiClipErrorKind.Unavailable,
            >= HttpStatusCode.InternalServerError => AiClipErrorKind.Busy,
            _ => AiClipErrorKind.Failed,
        };
        return new AiClipException(kind, $"{(int)response.StatusCode} {code}".TrimEnd());
    }
}
