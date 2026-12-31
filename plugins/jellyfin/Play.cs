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
    private readonly long _startedAt = startedAt;
    private long _last = startedAt;
    private long _position = position;
    private bool _playing = true;

    public ItemInfo Item { get; } = item;

    public long PlayedMs { get; private set; }

    /// <summary>True when a new start for the same track begins another play instead of repeating this one's start.</summary>
    public bool IsRestart(long position, string? session) =>
        (PlayedMs > 0 && position < _position)
        || (!string.IsNullOrEmpty(session) && !string.IsNullOrEmpty(playSessionId) && session != playSessionId);

    // The same play keeps its IDs, so one saved before a crash is recognised if it was finished after all.
    private readonly List<string> _ids = users.Select(_ => Guid.NewGuid().ToString("N")).ToList();

    /// <param name="position">Where the player is now, or null if it did not say.</param>
    public void Advance(long now, long? position, bool playing)
    {
        if (_playing && now > _last)
        {
            var elapsed = now - _last;
            // Less progress than time means it stalled. More, or going back, means a seek.
            if (position - _position is long moved and >= 0 && moved < elapsed)
            {
                elapsed = moved;
            }

            if (Item.DurationMs is long duration)
            {
                elapsed = Math.Min(elapsed, Math.Max(0, duration - _position));
            }

            PlayedMs += elapsed;
        }

        _last = Math.Max(_last, now);
        _position = position ?? _position;
        _playing = playing;
    }

    public IEnumerable<Play> Finish() => users.Select((user, n) => new Play
    {
        Id = _ids[n], User = user, Item = Item, StartedAt = _startedAt, EndedAt = _last,
        PlayedMs = PlayedMs, Client = client, Device = device,
    });
}
