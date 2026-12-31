using System.Text.Json;
using Revu.Core.Services;

namespace Revu.Core.Tests;

public sealed class RecordingTimelineTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "Revu.Timing.Tests", Guid.NewGuid().ToString("N"));
    private string Video => Path.Combine(_root, "match.mp4");
    public RecordingTimelineTests() => Directory.CreateDirectory(_root);

    [Fact]
    public void LegacyVideoAndGeneratedClipKeepZeroOffsetWithoutCreatingMetadata()
    {
        Assert.Equal(0, RecordingTimeline.ReadGameTimeAtVideoStart(Video));
        Assert.Equal((10d, 20d), RecordingTimeline.ToMediaRange(Video, 10, 20));
        Assert.Empty(Directory.GetFiles(_root));
    }

    [Fact]
    public void PartialCompanionKeepsItsVerifiedOffsetAndOldCompanionsDefaultToComplete()
    {
        Write(new(1, 42, "match.mp4", 120, IsPartial: true));
        Assert.True(RecordingTimeline.ReadTiming(Video, 42)!.IsPartial);
        Assert.Equal((480d, 495d), RecordingTimeline.ToMediaRange(Video, 600, 615));
        File.WriteAllText(Video + RecordingTimeline.Suffix,
            "{\"schema\":1,\"gameId\":42,\"fileName\":\"match.mp4\",\"gameTimeAtVideoStart\":120}");
        Assert.False(RecordingTimeline.ReadTiming(Video, 42)!.IsPartial);
        Assert.Equal(120, RecordingTimeline.ReadGameTimeAtVideoStart(Video, 42));
    }

    [Theory]
    [InlineData(-40.125, 640.125, 655.125)]
    [InlineData(15.5, 584.5, 599.5)]
    [InlineData(0, 600, 615)]
    public void LoadingAndLateStartOffsetsTranslateGameRangeExactlyOnce(double offset, double start, double end)
    {
        Write(new(1, 42, "match.mp4", offset));
        Assert.Equal(offset, RecordingTimeline.ReadGameTimeAtVideoStart(Video, 42));
        Assert.Equal((start, end), RecordingTimeline.ToMediaRange(Video, 600, 615));
        Assert.Equal((600d, 615d), RecordingTimeline.ToMediaRange(Path.Combine(_root, "exported-clip.mp4"), 600, 615));
    }

    [Theory]
    [InlineData(-30.25, 1830.25, 1800, true)]  // from the loading screen to the end
    [InlineData(-30.25, 1820.25, 1800, true)]  // League's length passes the video by a few seconds
    [InlineData(-30.25, 1820, 1800, false)]    // cut off before the end
    [InlineData(2, 1798, 1800, true)]
    [InlineData(2.5, 1797.5, 1800, false)]     // began late
    [InlineData(-30.25, 1830.25, 0, false)]    // the length of the match is unknown
    public void AWholeVideoRunsFromTheFirstSecondsToTheEndOfItsMatch(double start, double video, double match, bool whole) =>
        Assert.Equal(whole, RecordingTimeline.CoversMatch(start, video, match));

    [Fact]
    public void UncapturedPrefixIsClampedAndEntirelyUncapturedMomentIsRejected()
    {
        Write(new(1, 42, "match.mp4", 15));
        Assert.Equal((0d, 5d), RecordingTimeline.ToMediaRange(Video, 10, 20));
        Assert.Throws<ArgumentException>(() => RecordingTimeline.ToMediaRange(Video, 1, 10));
    }

    [Fact]
    public void WrongMatchFilenameSchemaAndOutOfBoundsOffsetsAreRejected()
    {
        foreach (var timing in new[] { new RecordingTiming(1, 43, "match.mp4", 0), new(1, 42, "other.mp4", 0),
            new(2, 42, "match.mp4", 0), new(1, 42, "match.mp4", -601), new(1, 42, "match.mp4", 7201) })
        {
            Write(timing);
            Assert.Throws<InvalidDataException>(() => RecordingTimeline.ReadGameTimeAtVideoStart(Video, 42));
        }
    }

    [Fact]
    public void CorruptAndOversizedMetadataFailInsteadOfSilentlyMisaligningClips()
    {
        File.WriteAllText(Video + RecordingTimeline.Suffix, "{ broken");
        Assert.Throws<InvalidDataException>(() => RecordingTimeline.ToMediaRange(Video, 10, 20));
        File.WriteAllText(Video + RecordingTimeline.Suffix, new string(' ', 4097));
        Assert.Throws<InvalidDataException>(() => RecordingTimeline.ReadGameTimeAtVideoStart(Video));
    }

    private void Write(RecordingTiming timing) => File.WriteAllText(Video + RecordingTimeline.Suffix,
        JsonSerializer.Serialize(timing, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    public void Dispose() => Directory.Delete(_root, recursive: true);
}
