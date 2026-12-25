#nullable enable

using Microsoft.Extensions.Logging;

namespace Revu.Core.Services;

public sealed record AiClipSearch(string VideoPath, string Objective, string Details, string Champion, string Role,
    int DurationS, IReadOnlyList<AiClipEvent> Events, IReadOnlyList<double> Decided);

public sealed record AiClipMoment(double At, int Confidence);

/// <summary>What a search is doing: <c>plan</c>, <c>watch</c> (reading a stretch), <c>pick</c> (choosing moments in it)
/// or <c>look</c> (a closer look at one moment, where <c>From</c> = <c>To</c>). Times are game-clock seconds.</summary>
/// <param name="Share">Share of the whole search that is done, 0 to 1.</param>
public sealed record AiClipProgress(double Share, string Step, int From = 0, int To = 0);

public enum AiClipOutcome { Done, NotVisible, TooShort }

public sealed record AiClipSearchResult(AiClipOutcome Outcome, IReadOnlyList<AiClipMoment> Moments);

/// <summary>
/// Finds the moments of one game that match one objective, in two passes: small frames of the whole
/// stretch pick candidates, then larger frames around each candidate settle it.
/// </summary>
public sealed class AiClipFinder(IAiClipClient client, ILogger<AiClipFinder> logger)
{
    public const int ScanFrames = 70;
    public const int MaxLooks = 8;
    private const int LookBeforeS = 12, LookAfterS = 8, LookEveryS = 2;
    private const double CandidateGapS = 15, ClipGapS = 10;

    /// <summary>Waits before asking again when the server is busy or out of reach.</summary>
    internal TimeSpan[] RetryDelays { get; set; } = [TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(60)];

    /// <summary>Reads frames from <c>start</c> to <c>end</c>, one every <c>every</c> seconds.</summary>
    public delegate Task<IReadOnlyList<AiClipFrame>> ReadFrames(double start, double end, int every, int width, int height, CancellationToken ct);

    /// <param name="read">Supplied by the caller, which decides when the PC is free to decode video.</param>
    public async Task<AiClipSearchResult> FindAsync(AiClipSearch search, string token, ReadFrames read,
        IProgress<AiClipProgress>? progress, CancellationToken ct)
    {
        progress?.Report(new(0, "plan"));
        var plan = await RetryAsync(() => client.PlanAsync(search.Objective, search.Details, search.Role, search.DurationS, token, ct), ct).ConfigureAwait(false);
        if (!plan.Visible) return new(AiClipOutcome.NotVisible, []);
        if (plan.TooShort || plan.EveryS <= 0 || plan.EndS <= plan.StartS) return new(AiClipOutcome.TooShort, []);

        var goal = new AiClipGoal(search.Objective, plan.WhatCounts, search.Champion, search.Role, plan.Order);
        var firstOnes = plan.Order == "first";
        var stretch = (double)ScanFrames * plan.EveryS;
        var parts = (int)Math.Ceiling((plan.EndS - plan.StartS) / stretch);
        var candidates = new List<(int Rank, double T)>();
        var seen = new List<double>();
        var found = new List<AiClipMoment>();
        int looks = 0, answered = 0;
        AiClipException? unanswered = null;
        const double planned = 0.04, scanned = 0.6;
        double share = planned;

        for (var part = 0; part < parts; part++)
        {
            var start = plan.StartS + part * stretch;
            var (from, to) = ((int)start, (int)Math.Min(plan.EndS, start + stretch));
            Step("watch", planned + (scanned - planned) * part / parts, from, to);
            var frames = await read(start, Math.Min(plan.EndS, start + stretch), plan.EveryS, 896, 504, ct).ConfigureAwait(false);
            if (frames.Count == 0) continue;
            if (frames.Count > ScanFrames) frames = [.. frames.Take(ScanFrames)];
            Step("pick", planned + (scanned - planned) * (part + 0.5) / parts, from, to);
            var events = search.Events.Where(e => e.T >= frames[0].Time && e.T <= frames[^1].Time).ToList();
            var moments = await AnswerAsync(() => client.ScanAsync(goal, frames, events, token, ct)).ConfigureAwait(false);
            if (moments is null) continue;
            if (firstOnes)
            {
                // The objective wants the earliest ones: settle each stretch before reading the next, and stop when there are enough.
                foreach (var t in moments.Order()) await LookAsync(t).ConfigureAwait(false);
                if (found.Count >= plan.MaxClips || looks >= MaxLooks) break;
            }
            else candidates.AddRange(moments.Select((t, rank) => (rank, t)));
        }

        if (!firstOnes)
        {
            var all = candidates.OrderBy(c => c.Rank).ThenBy(c => c.T).ToList();
            for (var i = 0; i < all.Count && looks < MaxLooks; i++)
            {
                share = scanned + (1 - scanned) * looks / Math.Min(all.Count, MaxLooks);
                await LookAsync(all[i].T).ConfigureAwait(false);
            }
        }
        // Nothing at all came back: that is a failure, not "no moments in this game".
        if (answered == 0 && unanswered is not null) throw unanswered;

        var kept = new List<AiClipMoment>();
        foreach (var moment in firstOnes ? found.OrderBy(m => m.At) : found.OrderByDescending(m => m.Confidence).ThenBy(m => m.At))
            if (kept.Count < plan.MaxClips && kept.All(k => Math.Abs(k.At - moment.At) > ClipGapS)) kept.Add(moment);
        return new(AiClipOutcome.Done, [.. kept.OrderBy(m => m.At)]);

        void Step(string step, double done, int from, int to)
        {
            share = done;
            progress?.Report(new(share, step, from, to));
        }

        async Task LookAsync(double t)
        {
            if (looks >= MaxLooks || (firstOnes && found.Count >= plan.MaxClips)) return;
            // Already looked at, or already kept or dropped by the player.
            if (seen.Any(s => Math.Abs(s - t) <= CandidateGapS) || search.Decided.Any(d => Math.Abs(d - t) <= ClipGapS)) return;
            seen.Add(t);
            Step("look", share, (int)t, (int)t);
            var frames = await read(Math.Max(0, t - LookBeforeS), Math.Min(search.DurationS, t + LookAfterS), LookEveryS, 1280, 720, ct).ConfigureAwait(false);
            if (frames.Count == 0) return;
            looks++;
            var verdict = await AnswerAsync(() => client.LookAsync(goal, t, frames, token, ct)).ConfigureAwait(false);
            if (verdict is not { Shows: true }) return;
            if (search.Decided.Any(d => Math.Abs(d - verdict.At) <= ClipGapS) || found.Any(f => Math.Abs(f.At - verdict.At) <= ClipGapS)) return;
            found.Add(new AiClipMoment(verdict.At, verdict.Confidence));
        }

        // One unanswered request costs that stretch or candidate, never the whole search.
        async Task<T?> AnswerAsync<T>(Func<Task<T>> ask) where T : class
        {
            try
            {
                var answer = await RetryAsync(ask, ct).ConfigureAwait(false);
                answered++;
                return answer;
            }
            catch (AiClipException ex) when (ex.Kind == AiClipErrorKind.NoAnswer)
            {
                logger.LogInformation("AI clips: one request got no usable answer");
                unanswered = ex;
                return null;
            }
        }
    }

    private async Task<T> RetryAsync<T>(Func<Task<T>> ask, CancellationToken ct)
    {
        for (var attempt = 0; ; attempt++)
        {
            try { return await ask().ConfigureAwait(false); }
            catch (AiClipException ex) when (ex.Kind == AiClipErrorKind.Busy && attempt < RetryDelays.Length)
            {
                logger.LogInformation("AI clips: server busy ({Message}); asking again", ex.Message);
                await Task.Delay(RetryDelays[attempt], ct).ConfigureAwait(false);
            }
        }
    }
}
