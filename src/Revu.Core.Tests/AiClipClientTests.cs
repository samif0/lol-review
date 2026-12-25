using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using Revu.Core.Services;

namespace Revu.Core.Tests;

public sealed class AiClipClientTests
{
    private static readonly AiClipGoal Goal = new("Trade when they miss", "A trade with damage both ways", "Ahri", "MIDDLE", "best");

    private sealed class Stub(Func<HttpRequestMessage, string, HttpResponseMessage> reply) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct) =>
            reply(req, req.Content is null ? "" : await req.Content.ReadAsStringAsync(ct));
    }

    private static HttpResponseMessage Json(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private static AiClipClient Client(Func<HttpRequestMessage, string, HttpResponseMessage> reply) =>
        new(new HttpClient(new Stub(reply)), NullLogger<AiClipClient>.Instance, "https://proxy.test/");

    [Fact]
    public async Task Scan_SendsAHeaderLineThenOneFramePerLine()
    {
        HttpRequestMessage? sent = null;
        string body = "";
        long? length = null;
        var client = Client((r, b) =>
        {
            (sent, body, length) = (r, b, r.Content!.Headers.ContentLength);
            return Json(HttpStatusCode.OK, """{"moments":[95,130]}""");
        });

        var moments = await client.ScanAsync(Goal, [new(92.5, [0xFF, 0xD8, 1]), new(97.5, [0xFF, 0xD8, 2])],
            [new(95, "kill")], "tok", CancellationToken.None);

        Assert.Equal([95d, 130d], moments);
        Assert.Equal("https://proxy.test/ai-clips/scan", sent!.RequestUri!.ToString());
        Assert.Equal("Bearer tok", sent.Headers.Authorization!.ToString());
        Assert.Equal("text/plain", sent.Content!.Headers.ContentType!.MediaType);
        Assert.Equal(Encoding.UTF8.GetByteCount(body), length);
        var lines = body.Split('\n');
        Assert.Equal(3, lines.Length);
        Assert.Equal(Convert.ToBase64String([0xFF, 0xD8, 2]), lines[2]);
        var header = JsonDocument.Parse(lines[0]).RootElement;
        Assert.Equal(97.5, header.GetProperty("times")[1].GetDouble());
        Assert.Equal("A trade with damage both ways", header.GetProperty("what_counts").GetString());
        Assert.Equal(95, header.GetProperty("events")[0].GetProperty("t").GetInt32());
        Assert.Equal("kill", header.GetProperty("events")[0].GetProperty("kind").GetString());
    }

    [Fact]
    public async Task Plan_ReadsTheServersAnswer()
    {
        var client = Client((_, body) =>
        {
            Assert.Equal(1800, JsonDocument.Parse(body).RootElement.GetProperty("duration_s").GetInt32());
            return Json(HttpStatusCode.OK, """{"visible":true,"what_counts":"x","start_s":90,"end_s":840,"every_s":5,"order":"first","max_clips":5}""");
        });

        Assert.Equal(new AiClipPlan(true, false, "x", 90, 840, 5, "first", 5),
            await client.PlanAsync("t", "d", "MIDDLE", 1800, "tok", CancellationToken.None));
    }

    [Theory]
    [InlineData(401, "unauthorized", AiClipErrorKind.NeedsLogin)]
    [InlineData(403, "not_allowed", AiClipErrorKind.NotAllowed)]
    [InlineData(404, null, AiClipErrorKind.Unavailable)]
    [InlineData(422, "no_answer", AiClipErrorKind.NoAnswer)]
    [InlineData(429, "ai_clips_quota", AiClipErrorKind.Quota)]
    [InlineData(429, "rate_limited", AiClipErrorKind.Busy)]
    [InlineData(503, "ai_clips_busy", AiClipErrorKind.Busy)]
    [InlineData(503, "ai_clips_unavailable", AiClipErrorKind.Unavailable)]
    [InlineData(400, "bad_request", AiClipErrorKind.Failed)]
    public async Task Errors_MapToKinds(int status, string? code, AiClipErrorKind expected)
    {
        var client = Client((_, _) => code is null
            ? new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent("Not Found") }
            : Json((HttpStatusCode)status, JsonSerializer.Serialize(new { error = code })));

        var ex = await Assert.ThrowsAsync<AiClipException>(() => client.LookAsync(Goal, 5, [new(5, [1])], "tok", CancellationToken.None));

        Assert.Equal(expected, ex.Kind);
    }

    [Fact]
    public async Task Access_OnAServerWithoutTheRoutes_IsNotAllowed() =>
        Assert.Equal(new AiClipAccess(false, false), await Client((_, _) => new(HttpStatusCode.NotFound)).GetAccessAsync("tok", CancellationToken.None));
}
