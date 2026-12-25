using Microsoft.Extensions.Logging.Abstractions;
using Revu.Core.Services;

namespace Revu.Core.Tests;

public sealed class AiClipFinderTests
{
    private sealed class FakeServer : IAiClipClient
    {
        public AiClipPlan Plan { get; set; } = new(true, false, "counts", 0, 1050, 5, "best", 3);
        public Func<double, double, IReadOnlyList<double>> OnScan { get; set; } = (_, _) => [];
        public Func<double, AiClipVerdict> OnLook { get; set; } = at => new(true, 80, at);
        public List<(double From, double To, int Frames, int Events)> Scans { get; } = [];
        public List<double> Looks { get; } = [];
        public int Plans { get; private set; }
        public int BusyPlans { get; set; }

        public Task<AiClipAccess> GetAccessAsync(string token, CancellationToken ct) => Task.FromResult(new AiClipAccess(true, true));

        public Task<AiClipPlan> PlanAsync(string objective, string details, string role, int durationS, string token, CancellationToken ct) =>
            ++Plans <= BusyPlans ? throw new AiClipException(AiClipErrorKind.Busy, "busy") : Task.FromResult(Plan);

        public Task<IReadOnlyList<double>> ScanAsync(AiClipGoal goal, IReadOnlyList<AiClipFrame> frames, IReadOnlyList<AiClipEvent> events,
            string token, CancellationToken ct)
        {
            Scans.Add((frames[0].Time, frames[^1].Time, frames.Count, events.Count));
            return Task.FromResult(OnScan(frames[0].Time, frames[^1].Time));
        }

        public Task<AiClipVerdict> LookAsync(AiClipGoal goal, double at, IReadOnlyList<AiClipFrame> frames, string token, CancellationToken ct)
        {
            Assert.InRange(frames.Count, 1, 12);
            Looks.Add(at);
            return Task.FromResult(OnLook(at));
        }
    }

    private static Task<IReadOnlyList<AiClipFrame>> Read(double start, double end, int every, int width, int height, CancellationToken ct)
    {
        var frames = new List<AiClipFrame>();
        for (var t = start + every / 2.0; t < end; t += every) frames.Add(new(t, [1]));
        return Task.FromResult<IReadOnlyList<AiClipFrame>>(frames);
    }

    private static Task<AiClipSearchResult> Find(FakeServer server, IReadOnlyList<double>? decided = null, IReadOnlyList<AiClipEvent>? events = null) =>
        new AiClipFinder(server, NullLogger<AiClipFinder>.Instance) { RetryDelays = [TimeSpan.Zero, TimeSpan.Zero] }
            .FindAsync(new("v.mp4", "Trade", "", "Ahri", "MIDDLE", 1800, events ?? [], decided ?? []), "tok", Read, null, CancellationToken.None);

    [Fact]
    public async Task Best_KeepsTheMostConfidentInTimeOrder()
    {
        var server = new FakeServer
        {
            OnScan = (from, _) => [from + 20, from + 60],
            OnLook = at => new(at != 22.5, (int)(at / 10), at),
        };

        var result = await Find(server, events: [new(100, "kill"), new(600, "death")]);

        Assert.Equal(3, server.Scans.Count);
        Assert.All(server.Scans, s => Assert.Equal(70, s.Frames));
        Assert.Equal([1, 1, 0], server.Scans.Select(s => s.Events));
        Assert.Equal([412.5, 722.5, 762.5], result.Moments.Select(m => m.At));
    }

    [Fact]
    public async Task Progress_NamesEachStepAndNeverGoesBack()
    {
        var server = new FakeServer { OnScan = (from, _) => [from + 20], OnLook = at => new(true, 50, at) };
        var steps = new List<AiClipProgress>();

        await new AiClipFinder(server, NullLogger<AiClipFinder>.Instance).FindAsync(
            new("v.mp4", "Trade", "", "Ahri", "MIDDLE", 1800, [], []), "tok", Read, new Sink(steps), CancellationToken.None);

        Assert.Equal(["plan", "watch", "pick", "watch", "pick", "watch", "pick", "look", "look", "look"], steps.Select(s => s.Step));
        Assert.Equal(steps.Select(s => s.Share).Order(), steps.Select(s => s.Share));
        Assert.All(steps, s => Assert.InRange(s.Share, 0, 0.99));
        Assert.All(steps.Where(s => s.Step == "watch"), s => Assert.True(s.To > s.From));
        Assert.Equal(server.Looks.Select(t => (int)t), steps.Where(s => s.Step == "look").Select(s => s.From));
    }

    private sealed class Sink(List<AiClipProgress> steps) : IProgress<AiClipProgress>
    {
        public void Report(AiClipProgress value) => steps.Add(value);
    }

    [Fact]
    public async Task First_StopsReadingOnceThereAreEnough()
    {
        var server = new FakeServer
        {
            Plan = new(true, false, "counts", 0, 1050, 5, "first", 2),
            OnScan = (_, _) => [200, 100, 300],
        };

        var result = await Find(server);

        Assert.Single(server.Scans);
        Assert.Equal([100d, 200d], server.Looks);
        Assert.Equal([100d, 200d], result.Moments.Select(m => m.At));
    }

    [Fact]
    public async Task NeverLooksMoreThanEightTimes_AndSkipsNearbyOrDecidedMoments()
    {
        var server = new FakeServer { OnScan = (from, _) => [from + 20, from + 30, from + 80, from + 140, from + 200] };

        var result = await Find(server, decided: [82.5]);

        Assert.True(server.Looks.Count <= AiClipFinder.MaxLooks);
        Assert.DoesNotContain(82.5, server.Looks);
        for (var i = 0; i < server.Looks.Count; i++)
            for (var j = i + 1; j < server.Looks.Count; j++) Assert.True(Math.Abs(server.Looks[i] - server.Looks[j]) > 15);
        Assert.Equal(3, result.Moments.Count);
    }

    [Fact]
    public async Task OneUnansweredRequest_CostsOnlyThatStretch()
    {
        var server = new FakeServer
        {
            OnScan = (from, _) => from < 300 ? throw new AiClipException(AiClipErrorKind.NoAnswer, "422") : from < 600 ? [500] : [],
        };

        Assert.Equal([500d], (await Find(server)).Moments.Select(m => m.At));
    }

    [Fact]
    public async Task NoAnswerAtAll_Fails()
    {
        var server = new FakeServer { OnScan = (_, _) => throw new AiClipException(AiClipErrorKind.NoAnswer, "422") };

        await Assert.ThrowsAsync<AiClipException>(() => Find(server));
    }

    [Fact]
    public async Task Busy_IsAskedAgain_ThenGivesUp()
    {
        var server = new FakeServer { BusyPlans = 2 };
        Assert.Equal(AiClipOutcome.Done, (await Find(server)).Outcome);

        var ex = await Assert.ThrowsAsync<AiClipException>(() => Find(new FakeServer { BusyPlans = 3 }));
        Assert.Equal(AiClipErrorKind.Busy, ex.Kind);
    }

    [Fact]
    public async Task ObjectiveNoRecordingCanShow_ReadsNoVideo()
    {
        var server = new FakeServer { Plan = new(false) };

        Assert.Equal(AiClipOutcome.NotVisible, (await Find(server)).Outcome);
        Assert.Empty(server.Scans);
    }
}
