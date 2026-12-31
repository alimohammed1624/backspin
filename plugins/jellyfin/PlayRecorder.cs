using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Backspin;

/// <summary>Turns Jellyfin's playback events into measured plays.</summary>
public sealed class PlayRecorder(ISessionManager sessions, Outbox outbox, ILogger<PlayRecorder> logger) : IHostedService
{
    private readonly Dictionary<string, Listening> _active = [];

    public Task StartAsync(CancellationToken cancellationToken)
    {
        outbox.Snapshot = () =>
        {
            lock (_active)
            {
                foreach (var (key, listening) in _active.Where(pair => pair.Value.IsAbandoned(Now())).ToList())
                {
                    _active.Remove(key);
                    outbox.Add(listening.Finish());
                }

                return _active.Values.SelectMany(listening => listening.SoFar(Now())).ToList();
            }
        };
        sessions.PlaybackStart += OnStart;
        sessions.PlaybackProgress += OnProgress;
        sessions.PlaybackStopped += OnStopped;
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        sessions.PlaybackStart -= OnStart;
        sessions.PlaybackProgress -= OnProgress;
        sessions.PlaybackStopped -= OnStopped;
        lock (_active)
        {
            foreach (var key in _active.Keys.ToList())
            {
                Finish(key, Now(), null);
            }
        }

        return Task.CompletedTask;
    }

    private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static long? Position(PlaybackProgressEventArgs e) => e.PlaybackPositionTicks / TimeSpan.TicksPerMillisecond;

    private void OnStart(object? sender, PlaybackProgressEventArgs e) => Handle(e, (key, audio, now) =>
    {
        if (_active.TryGetValue(key, out var current))
        {
            var position = Position(e) ?? 0;
            if (current.Item.Id == Id(audio) && !current.IsRestart(position, e.PlaySessionId))
            {
                current.Advance(now, position, !e.IsPaused);
                return;
            }

            Finish(key, now, null);
        }

        Begin(key, e, audio, now);
    });

    private void OnProgress(object? sender, PlaybackProgressEventArgs e)
    {
        // Jellyfin makes these up every second between real reports, guessing the position.
        if (e.IsAutomated)
        {
            return;
        }

        Handle(e, (key, audio, now) =>
        {
            if (_active.TryGetValue(key, out var current) && current.Item.Id != Id(audio))
            {
                Finish(key, now, null);
                current = null;
            }

            if (current is null)
            {
                // The start was missed, for example because Jellyfin restarted during the track.
                Begin(key, e, audio, now);
            }
            else
            {
                current.Advance(now, Position(e), !e.IsPaused);
            }
        });
    }

    private void OnStopped(object? sender, PlaybackStopEventArgs e) => Handle(e, (key, audio, now) =>
    {
        if (_active.TryGetValue(key, out var current) && current.Item.Id == Id(audio) && current.IsSameSession(e.PlaySessionId))
        {
            // Some players report 0 when they stop, wherever they were.
            Finish(key, now, Position(e) is > 0 and var position ? position : null);
        }
    });

    private void Handle(PlaybackProgressEventArgs e, Action<string, Audio, long> action)
    {
        // Audiobooks are a kind of Audio to Jellyfin.
        if (e.Item is not Audio audio || audio is AudioBook || e.Users.Count == 0 || (e.Session?.Id ?? e.DeviceId) is not { } key)
        {
            return;
        }

        try
        {
            lock (_active)
            {
                action(key, audio, Now());
            }
        }
        catch (Exception error)
        {
            // Playback must go on whatever happens here.
            logger.LogError(error, "Could not record a play");
        }
    }

    private void Begin(string key, PlaybackProgressEventArgs e, Audio audio, long now)
    {
        var users = e.Users.Select(u => new UserRef(u.Id.ToString("N"), u.Username)).ToList();
        var listening = new Listening(Describe(audio), users, e.ClientName, e.DeviceName, now, Position(e) ?? 0, e.PlaySessionId);
        listening.Advance(now, null, !e.IsPaused);
        _active[key] = listening;
    }

    private void Finish(string key, long now, long? position)
    {
        if (_active.Remove(key, out var listening))
        {
            listening.Advance(now, position, false);
            outbox.Add(listening.Finish());
        }
    }

    private static string Id(Audio audio) => audio.Id.ToString("N");

    internal static ItemInfo Describe(Audio audio) => new()
    {
        Id = Id(audio),
        Title = string.IsNullOrWhiteSpace(audio.Name) ? "Unknown title" : audio.Name,
        Artist = audio.Artists.Count > 0 ? string.Join("; ", audio.Artists) : null,
        AlbumArtist = audio.AlbumArtists.Count > 0 ? string.Join("; ", audio.AlbumArtists) : null,
        Album = audio.Album,
        DurationMs = audio.RunTimeTicks / TimeSpan.TicksPerMillisecond,
        Path = audio.Path,
        RecordingId = audio.GetProviderId(MetadataProvider.MusicBrainzRecording),
    };
}
