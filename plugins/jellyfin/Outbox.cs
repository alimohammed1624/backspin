using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Backspin;

/// <summary>Keeps every play in a file until backspin has accepted it.</summary>
public sealed class Outbox(IApplicationPaths paths, IHttpClientFactory http, ILogger<Outbox> logger) : BackgroundService
{
    private const int BatchSize = 200;
    private static readonly TimeSpan _retryEvery = TimeSpan.FromSeconds(30);

    private readonly string _folder = Path.Combine(paths.DataPath, "backspin-outbox");
    private readonly SemaphoreSlim _news = new(0);
    private string? _lastProblem;

    private record Refusal(int Index, string Error);

    private record Answer(List<Refusal>? Rejected);

    public void Add(IEnumerable<Play> plays)
    {
        Directory.CreateDirectory(_folder);
        foreach (var play in plays)
        {
            // Written under another name first, so a half-written play is never read.
            var file = Path.Combine(_folder, $"{play.EndedAt}-{play.Id}.json");
            File.WriteAllText(file + ".part", JsonSerializer.Serialize(play));
            File.Move(file + ".part", file);
        }

        _news.Release();
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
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
            foreach (var file in files)
            {
                plays.Add(JsonSerializer.Deserialize<JsonElement>(await File.ReadAllTextAsync(file, cancel).ConfigureAwait(false)));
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
                logger.LogWarning("A play was refused: {Reason}", refusal.Error);
            }

            foreach (var file in files)
            {
                File.Delete(file);
            }
        }
    }
}
