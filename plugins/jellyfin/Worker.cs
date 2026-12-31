using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Jellyfin.Data.Enums;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Playlists;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Playlists;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Backspin;

/// <summary>Asks backspin what to do, such as saving a playlist, and does it as the user it is for.</summary>
public sealed class Worker(
    IHttpClientFactory http, ILibraryManager library, IUserManager users, IPlaylistManager playlists, ISessionManager sessions, ILogger<Worker> logger) : BackgroundService
{
    private const int WaitSeconds = 25;

    private record WantedTrack(string? Id, string Title);

    private record JobUser(string Id);

    private record Job(int Id, string Kind, JobUser User, List<WantedTrack>? Tracks, string? PlaylistId, string? Name, List<string>? Songs,
        string? Place, int Index, long PositionMs, bool Interrupt);

    private record Work(List<Job>? Jobs)
    {
        [System.Text.Json.Serialization.JsonPropertyName("work")]
        public List<Job>? Jobs { get; init; } = Jobs;
    }

    private record Done(int Id, string? Error, object? Result);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var done = new List<Done>();
        string? lastProblem = null;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var jobs = await Ask(done, stoppingToken).ConfigureAwait(false);
                done.Clear();
                lastProblem = null;
                foreach (var job in jobs)
                {
                    done.Add(await Perform(job).ConfigureAwait(false));
                }
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                // The outbox reports the same trouble, so this is only for whoever is looking closely.
                if (lastProblem != error.Message)
                {
                    logger.LogDebug("Could not ask for work: {Problem}", error.Message);
                }

                lastProblem = error.Message;
                await Task.Delay(TimeSpan.FromSeconds(15), stoppingToken).ConfigureAwait(false);
            }
        }
    }

    private async Task<List<Job>> Ask(List<Done> done, CancellationToken cancel)
    {
        var config = Plugin.Instance?.Configuration;
        if (string.IsNullOrEmpty(config?.Url) || string.IsNullOrEmpty(config.Token))
        {
            throw new InvalidOperationException("Not set up yet");
        }

        using var request = new HttpRequestMessage(HttpMethod.Post, config.Url.TrimEnd('/') + "/api/plugin/work")
        {
            Content = JsonContent.Create(new { done, waitSeconds = WaitSeconds }, options: JsonSerializerOptions.Web),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", config.Token);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        timeout.CancelAfter(TimeSpan.FromSeconds(WaitSeconds + 15));
        using var response = await http.CreateClient(NamedClient.Default).SendAsync(request, timeout.Token).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        var work = await response.Content.ReadFromJsonAsync<Work>(JsonSerializerOptions.Web, timeout.Token).ConfigureAwait(false);
        return work?.Jobs ?? [];
    }

    private async Task<Done> Perform(Job job)
    {
        try
        {
            var user = users.GetUserById(Guid.Parse(job.User.Id)) ?? throw new InvalidOperationException("This user no longer exists");
            switch (job.Kind)
            {
                case "playlist-find" or "queue-find":
                    var found = job.Tracks!.Select(track => Find(track, user).Select(PlayRecorder.Describe).ToList()).ToList();
                    return new Done(job.Id, null, new { found });
                case "playlist-save":
                    return new Done(job.Id, null, new { playlistId = await SavePlaylist(job, user.Id).ConfigureAwait(false) });
                case "queue-read":
                    return new Done(job.Id, null, new { places = Devices(user).Select(Describe).ToList() });
                case "queue-load":
                    var device = DeviceOf(job, user);
                    if (IsPlaying(device) && !job.Interrupt)
                    {
                        // It was free when the person looked.
                        return new Done(job.Id, "playing", null);
                    }

                    var (before, at, _) = QueueOf(device);
                    var songs = job.Songs!.Select(Guid.Parse).ToArray();
                    // Jellyfin's web player loses its place in a queue that holds a track twice. Starting at the current one avoids that.
                    var skip = songs.Distinct().Count() < songs.Length ? job.Index : 0;
                    await sessions.SendPlayCommand(string.Empty, device.Id, new PlayRequest
                    {
                        ItemIds = songs[skip..], StartIndex = job.Index - skip, StartPositionTicks = job.PositionMs * TimeSpan.TicksPerMillisecond,
                        PlayCommand = PlayCommand.PlayNow, ControllingUserId = user.Id,
                    }, CancellationToken.None).ConfigureAwait(false);
                    return new Done(job.Id, null, new
                    {
                        before = new { songs = before.Select(a => a.Id.ToString("N")), index = at, positionMs = PositionOf(device) },
                    });
                case "queue-pause":
                    await sessions.SendPlaystateCommand(
                        string.Empty, DeviceOf(job, user).Id, new PlaystateRequest { Command = PlaystateCommand.Pause }, CancellationToken.None).ConfigureAwait(false);
                    return new Done(job.Id, null, new { });
                default:
                    return new Done(job.Id, "The Jellyfin plugin needs an update for this", null);
            }
        }
        catch (Exception error)
        {
            logger.LogWarning(error, "Could not do {Kind}", job.Kind);
            return new Done(job.Id, "Jellyfin could not do this: " + error.Message, null);
        }
    }

    /// <summary>The track with this ID, or else everything with its title. backspin decides which one it is.</summary>
    private IEnumerable<Audio> Find(WantedTrack track, Jellyfin.Database.Implementations.Entities.User user)
    {
        if (Guid.TryParse(track.Id, out var id) && library.GetItemById<Audio>(id, user) is { } known)
        {
            return [known];
        }

        return library.GetItemList(new InternalItemsQuery(user)
        {
            IncludeItemTypes = [BaseItemKind.Audio], SearchTerm = track.Title, Recursive = true, Limit = 40,
        }).OfType<Audio>();
    }

    /// <summary>This user's devices that play music or can be told to.</summary>
    private IEnumerable<SessionInfo> Devices(Jellyfin.Database.Implementations.Entities.User user) => sessions.Sessions.Where(s =>
        s.UserId == user.Id && s.IsActive && (s.SupportsMediaControl || s.FullNowPlayingItem is Audio));

    private SessionInfo DeviceOf(Job job, Jellyfin.Database.Implementations.Entities.User user) =>
        Devices(user).FirstOrDefault(s => s.Id == job.Place) ?? throw new InvalidOperationException("That device is not connected any more");

    private static bool IsPlaying(SessionInfo session) => session.FullNowPlayingItem is not null && session.PlayState is { IsPaused: false };

    private static long PositionOf(SessionInfo session) => (session.PlayState?.PositionTicks ?? 0) / TimeSpan.TicksPerMillisecond;

    /// <summary>The queue, the current place in it, and whether it is the whole queue.</summary>
    private (List<Audio> Queue, int Index, bool Whole) QueueOf(SessionInfo session)
    {
        if (session.FullNowPlayingItem is not Audio current)
        {
            return ([], 0, true);
        }

        // Jellyfin 12.4 updates the queue only when playback stops, so it may be from an earlier session.
        var entries = (session.NowPlayingQueue ?? [])
            .Select(entry => (entry.PlaylistItemId, Audio: library.GetItemById<Audio>(entry.Id)))
            .Where(entry => entry.Audio is not null).ToList();
        // A track can be in there twice, so its entry decides and not the track.
        var index = entries.FindIndex(entry => entry.Audio!.Id == current.Id && entry.PlaylistItemId == session.PlaylistItemId);
        if (index < 0)
        {
            index = entries.Count(entry => entry.Audio!.Id == current.Id) == 1 ? entries.FindIndex(entry => entry.Audio!.Id == current.Id) : -1;
        }

        return index < 0 ? ([current], 0, false) : (entries.Select(entry => entry.Audio!).ToList(), index, true);
    }

    private object Describe(SessionInfo session)
    {
        var (queue, index, whole) = QueueOf(session);
        // Of a very long queue only a part can move: a little before the current track, and what follows.
        var first = Math.Max(0, Math.Min(index - 50, queue.Count - 500));
        return new
        {
            id = session.Id, name = $"{session.DeviceName}, {session.Client}", receives = session.SupportsMediaControl,
            playing = IsPlaying(session), whole,
            changedAt = new DateTimeOffset(DateTime.SpecifyKind(session.LastActivityDate, DateTimeKind.Utc)).ToUnixTimeMilliseconds(),
            index = index - first, positionMs = PositionOf(session), skipped = first, total = queue.Count,
            items = queue.Skip(first).Take(500).Select(PlayRecorder.Describe).ToList(),
        };
    }

    private async Task<string> SavePlaylist(Job job, Guid userId)
    {
        var songs = job.Songs!.Select(Guid.Parse).ToList();
        if (Guid.TryParse(job.PlaylistId, out var existing) && playlists.GetPlaylists(userId).Any(p => p.Id == existing && p.OwnerUserId == userId))
        {
            await playlists.UpdatePlaylist(new PlaylistUpdateRequest { Id = existing, UserId = userId, Name = job.Name, Ids = songs, Public = false }).ConfigureAwait(false);
            return job.PlaylistId;
        }

        var created = await playlists.CreatePlaylist(new PlaylistCreationRequest
        {
            Name = job.Name, ItemIdList = songs, UserId = userId, MediaType = MediaType.Audio, Public = false,
        }).ConfigureAwait(false);
        return created.Id;
    }
}
