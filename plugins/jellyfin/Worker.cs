using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Jellyfin.Data.Enums;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Playlists;
using MediaBrowser.Model.Playlists;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Backspin;

/// <summary>Asks backspin what to do, such as saving a playlist, and does it as the user it is for.</summary>
public sealed class Worker(
    IHttpClientFactory http, ILibraryManager library, IUserManager users, IPlaylistManager playlists, ILogger<Worker> logger) : BackgroundService
{
    private const int WaitSeconds = 25;

    private record WantedTrack(string? Id, string Title);

    private record JobUser(string Id);

    private record Job(int Id, string Kind, JobUser User, List<WantedTrack>? Tracks, string? PlaylistId, string? Name, List<string>? Songs);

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
                case "playlist-find":
                    var found = job.Tracks!.Select(track => Find(track, user).Select(PlayRecorder.Describe).ToList()).ToList();
                    return new Done(job.Id, null, new { found });
                case "playlist-save":
                    return new Done(job.Id, null, new { playlistId = await SavePlaylist(job, user.Id).ConfigureAwait(false) });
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

    private async Task<string> SavePlaylist(Job job, Guid userId)
    {
        var songs = job.Songs!.Select(Guid.Parse).ToList();
        if (Guid.TryParse(job.PlaylistId, out var existing) && playlists.GetPlaylists(userId).Any(p => p.Id == existing && p.OwnerUserId == userId))
        {
            await playlists.UpdatePlaylist(new PlaylistUpdateRequest { Id = existing, UserId = userId, Name = job.Name, Ids = songs }).ConfigureAwait(false);
            return job.PlaylistId;
        }

        var created = await playlists.CreatePlaylist(new PlaylistCreationRequest
        {
            Name = job.Name, ItemIdList = songs, UserId = userId, MediaType = MediaType.Audio, Public = false,
        }).ConfigureAwait(false);
        return created.Id;
    }
}
