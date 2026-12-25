#nullable enable

using System.Globalization;
using Microsoft.Extensions.Logging;

namespace Revu.Core.Services;

/// <summary>Stills from a recording for clip finding.</summary>
public interface IAiClipFrameReader
{
    /// <summary>
    /// One JPEG every <paramref name="everyS"/> seconds between two game-clock times, with the chat box
    /// covered. Empty when the recording does not show that stretch. Throws <see cref="IOException"/>
    /// when the video can't be read.
    /// </summary>
    Task<IReadOnlyList<AiClipFrame>> ReadAsync(string videoPath, double startS, double endS, int everyS,
        int width, int height, CancellationToken ct);
}

public sealed class AiClipFrameReader(ILogger<AiClipFrameReader> logger) : IAiClipFrameReader
{
    private const int TimeoutSeconds = 300;
    // Other players' chat never leaves the PC. The box sits here at every HUD scale the game allows.
    private const string CoverChat = "drawbox=x=0:y=ih*0.36:w=iw*0.28:h=ih*0.33:color=black:t=fill";

    public async Task<IReadOnlyList<AiClipFrame>> ReadAsync(string videoPath, double startS, double endS, int everyS,
        int width, int height, CancellationToken ct)
    {
        var offset = RecordingTimeline.ReadGameTimeAtVideoStart(videoPath);
        // A recording that began mid-game has nothing before its own first second.
        var first = Math.Max(startS, Math.Max(0, Math.Ceiling(offset)));
        if (endS - first < 1) return [];
        var ffmpeg = await FfmpegRunner.FindFfmpegAsync(logger).ConfigureAwait(false)
            ?? throw new IOException("ffmpeg was not found.");

        var folder = Directory.CreateTempSubdirectory("revu-ai-clips-");
        try
        {
            var run = await FfmpegRunner.RunAsync(ffmpeg,
            [
                "-v", "error", "-hwaccel", "auto", "-ss", Number(first - offset), "-i", videoPath, "-t", Number(endS - first), "-an",
                "-vf", $"fps=1/{everyS}:start_time=0:round=near,scale={width}:{height},{CoverChat}",
                "-q:v", "4", Path.Combine(folder.FullName, "%04d.jpg"),
            ], TimeoutSeconds, ct).ConfigureAwait(false);
            if (!run.Succeeded)
            {
                logger.LogWarning("AI clips: reading frames failed (timed out {TimedOut}, rc {Code})", run.TimedOut, run.ExitCode);
                throw new IOException("The recording could not be read.");
            }
            var frames = new List<AiClipFrame>();
            foreach (var file in folder.GetFiles("*.jpg").OrderBy(f => f.Name, StringComparer.Ordinal))
            {
                // The fps filter hands back the frame in the middle of each interval.
                var time = first + (frames.Count + 0.5) * everyS;
                frames.Add(new AiClipFrame(time, await File.ReadAllBytesAsync(file.FullName, ct).ConfigureAwait(false)));
            }
            return frames;
        }
        finally
        {
            try { folder.Delete(recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { logger.LogDebug(ex, "AI clips: temp frames were kept"); }
        }
    }

    private static string Number(double value) => value.ToString("0.###", CultureInfo.InvariantCulture);
}
