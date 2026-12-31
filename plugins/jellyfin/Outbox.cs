using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Backspin;

/// <summary>
/// Keeps every play in a file until backspin has accepted it. Plays still going on
/// are noted down too, so a crash costs half a minute at most.
/// </summary>
public sealed class Outbox(IApplicationPaths paths, IHttpClientFactory http, ILogger<Outbox> logger) : BackgroundService
{
    private const int BatchSize = 200;
    private static readonly TimeSpan _retryEvery = TimeSpan.FromSeconds(30);

    private readonly string _folder = Path.Combine(paths.DataPath, "backspin-outbox");
    private readonly SemaphoreSlim _news = new(0);
    private string? _lastProblem;

    /// <summary>Returns the plays going on right now, as if they ended here.</summary>
    public Func<List<Play>>? Snapshot { get; set; }

    private string UnfinishedFile => Path.Combine(_folder, "unfinished");

    private string RefusedFolder => Path.Combine(_folder, "refused");

    private record Refusal(int Index, string Error);

    private record Answer(List<Refusal>? Rejected);

    public void Add(IEnumerable<Play> plays) => Add(plays, true);

    private void Add(IEnumerable<Play> plays, bool replace)
    {
        Directory.CreateDirectory(_folder);
        foreach (var play in plays)
        {
            // Written under another name first, so a half-written play is never read.
            var file = Path.Combine(_folder, $"{play.StartedAt}-{play.Id}.json");
            if (!replace && File.Exists(file))
            {
                continue;
            }

            WriteSafely(file, JsonSerializer.Serialize(play));
        }

        _news.Release();
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken).ConfigureAwait(false);
        // The recorder has stopped before this and put every play in the outbox complete.
        ForgetUnfinished();
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        RecoverUnfinished();
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                SaveUnfinished();
                await SendAll(stoppingToken).ConfigureAwait(false);
                _lastProblem = null;
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                // Said once, not every 30 seconds.
                if (_lastProblem != error.Message)
                {
                    logger.LogWarning("Plays are waiting: {Problem}", error.Message);
                }

                _lastProblem = error.Message;
            }

            await _news.WaitAsync(_retryEvery, stoppingToken).ConfigureAwait(false);
        }
    }

    /// <summary>After a power cut the file is either there in full or not at all.</summary>
    private static void WriteSafely(string file, string text)
    {
        using (var stream = File.Create(file + ".part"))
        {
            stream.Write(System.Text.Encoding.UTF8.GetBytes(text));
            stream.Flush(true);
        }

        File.Move(file + ".part", file, true);
    }

    private void Refuse(string file, string reason)
    {
        // Kept, in case the reason was a mistake such as a wrong clock.
        Directory.CreateDirectory(RefusedFolder);
        File.Move(file, Path.Combine(RefusedFolder, Path.GetFileName(file)), true);
        logger.LogWarning("A play was moved to {Folder}: {Reason}", RefusedFolder, reason);
    }

    private void ForgetUnfinished()
    {
        // Deleting fails if the folder was never needed.
        if (File.Exists(UnfinishedFile))
        {
            File.Delete(UnfinishedFile);
        }
    }

    private void SaveUnfinished()
    {
        var plays = Snapshot?.Invoke() ?? [];
        if (plays.Count == 0)
        {
            ForgetUnfinished();
            return;
        }

        Directory.CreateDirectory(_folder);
        WriteSafely(UnfinishedFile, JsonSerializer.Serialize(plays));
    }

    /// <summary>After a clean stop these were finished and sent under the same IDs, so sending them again adds nothing.</summary>
    private void RecoverUnfinished()
    {
        try
        {
            if (File.Exists(UnfinishedFile))
            {
                Add(JsonSerializer.Deserialize<List<Play>>(File.ReadAllText(UnfinishedFile)) ?? [], false);
                File.Delete(UnfinishedFile);
            }
        }
        catch (Exception error)
        {
            logger.LogWarning("Could not recover the plays from before the restart: {Problem}", error.Message);
        }
    }

    private async Task SendAll(CancellationToken cancel)
    {
        var config = Plugin.Instance?.Configuration;
        if (!Directory.Exists(_folder))
        {
            return;
        }

        foreach (var files in Directory.GetFiles(_folder, "*.json").Order(StringComparer.Ordinal).Chunk(BatchSize))
        {
            if (string.IsNullOrEmpty(config?.Url) || string.IsNullOrEmpty(config.Token))
            {
                throw new InvalidOperationException("Set the backspin address and token in the plugin settings");
            }

            var plays = new List<JsonElement>();
            var sent = new List<string>();
            foreach (var file in files)
            {
                try
                {
                    plays.Add(JsonSerializer.Deserialize<JsonElement>(await File.ReadAllTextAsync(file, cancel).ConfigureAwait(false)));
                    sent.Add(file);
                }
                catch (JsonException)
                {
                    Refuse(file, "the file is damaged");
                }
            }

            using var request = new HttpRequestMessage(HttpMethod.Post, config.Url.TrimEnd('/') + "/api/plugin/plays")
            {
                Content = JsonContent.Create(new { plays }),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", config.Token);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            timeout.CancelAfter(TimeSpan.FromSeconds(30));
            using var response = await http.CreateClient(NamedClient.Default).SendAsync(request, timeout.Token).ConfigureAwait(false);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                throw new HttpRequestException(response.StatusCode == HttpStatusCode.Unauthorized
                    ? "backspin does not accept this token"
                    : $"backspin answered {(int)response.StatusCode}");
            }

            var answer = await response.Content.ReadFromJsonAsync<Answer>(JsonSerializerOptions.Web, timeout.Token).ConfigureAwait(false);
            foreach (var refusal in answer?.Rejected ?? [])
            {
                Refuse(sent[refusal.Index], refusal.Error);
            }

            foreach (var file in sent)
            {
                File.Delete(file);
            }
        }
    }
}
