using System.Text.Json.Serialization;

namespace Backspin;

// The format of POST /api/plugin/plays. Times are Unix milliseconds.
public record UserRef([property: JsonPropertyName("id")] string Id, [property: JsonPropertyName("name")] string Name);

public record ItemInfo
{
    [JsonPropertyName("id")] public required string Id { get; init; }

    [JsonPropertyName("title")] public required string Title { get; init; }

    [JsonPropertyName("artist")] public string? Artist { get; init; }

    [JsonPropertyName("albumArtist")] public string? AlbumArtist { get; init; }

    [JsonPropertyName("album")] public string? Album { get; init; }

    [JsonPropertyName("durationMs")] public long? DurationMs { get; init; }

    [JsonPropertyName("path")] public string? Path { get; init; }

    [JsonPropertyName("mbid")] public string? RecordingId { get; init; }
}

public record Play
{
    [JsonPropertyName("feed")] public string Feed => "live";

    [JsonPropertyName("id")] public required string Id { get; init; }

    [JsonPropertyName("user")] public required UserRef User { get; init; }

    [JsonPropertyName("item")] public required ItemInfo Item { get; init; }

    [JsonPropertyName("startedAt")] public required long StartedAt { get; init; }

    [JsonPropertyName("endedAt")] public required long EndedAt { get; init; }

    [JsonPropertyName("playedMs")] public required long PlayedMs { get; init; }

    [JsonPropertyName("client")] public string? Client { get; init; }

    [JsonPropertyName("device")] public string? Device { get; init; }
}

/// <summary>One track playing in one session. Adds up the time it really played.</summary>
public class Listening(ItemInfo item, IReadOnlyList<UserRef> users, string? client, string? device, long startedAt, long position, string? playSessionId)
{
    private const long Minute = 60_000;
    private const long ReportDelay = 1500;

    private readonly long _startedAt = startedAt;
    private long _last = startedAt;
    private long _position = position;
    private bool _playing = true;
    private bool _reportsProgress;

    public ItemInfo Item { get; } = item;

    public long PlayedMs { get; private set; }

    /// <summary>False for a late message about an earlier play of the same track.</summary>
    public bool IsSameSession(string? session) =>
        string.IsNullOrEmpty(session) || string.IsNullOrEmpty(playSessionId) || session == playSessionId;

    /// <summary>True when a new start for the same track begins another play instead of repeating this one's start.</summary>
    public bool IsRestart(long position, string? session) =>
        (PlayedMs > 0 && position < _position)
        || !IsSameSession(session);

    // The same play keeps its IDs, so one saved before a crash is recognised if it was finished after all.
    private readonly List<string> _ids = users.Select(_ => Guid.NewGuid().ToString("N")).ToList();

    /// <summary>True once nothing has been heard for so long that the player must be gone.</summary>
    public bool IsAbandoned(long now) =>
        now - _last > (!_playing ? 12 * 60 * Minute : _reportsProgress ? 10 * Minute : Remaining + (10 * Minute));

    private long Remaining => Item.DurationMs is long duration ? Math.Max(0, duration - _position) : 10 * Minute;

    private bool IsSilent(long now) => now - _last > (_reportsProgress ? Minute : Remaining + Minute);

    /// <param name="position">Where the player is now, or null if it did not say.</param>
    public void Advance(long now, long? position, bool playing)
    {
        if (_playing && now > _last)
        {
            var elapsed = now - _last;
            if (position is null && IsSilent(now))
            {
                // The player went away at some point nobody knows, so only what it reported counts.
                return;
            }

            // The position is what counts. Only if it moved further than time allows, or back, was it a seek.
            if (position - _position is long moved and >= 0 && moved < elapsed + ReportDelay)
            {
                elapsed = moved;
            }

            PlayedMs += Math.Min(elapsed, Remaining);
        }

        _last = Math.Max(_last, now);
        _reportsProgress |= position > _position;
        _position = position ?? _position;
        _playing = playing;
    }

    /// <summary>The play as it would be if it ended right now. Nothing changes, because it probably goes on.</summary>
    public IEnumerable<Play> SoFar(long now)
    {
        var unreported = _playing && !IsSilent(now) ? Math.Clamp(now - _last, 0, Remaining) : 0;
        return Finish().Select(play => play with { EndedAt = _last + unreported, PlayedMs = PlayedMs + unreported });
    }

    public IEnumerable<Play> Finish() => users.Select((user, n) => new Play
    {
        Id = _ids[n], User = user, Item = Item, StartedAt = _startedAt, EndedAt = _last,
        PlayedMs = PlayedMs, Client = client, Device = device,
    });
}
