using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.DependencyInjection;

namespace Backspin;

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Where Jellyfin reaches backspin, for example http://backspin:4680.</summary>
    public string Url { get; set; } = string.Empty;

    /// <summary>The same value as BACKSPIN_JELLYFIN_TOKEN.</summary>
    public string Token { get; set; } = string.Empty;
}

public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public Plugin(IApplicationPaths paths, IXmlSerializer xml)
        : base(paths, xml) => Instance = this;

    public static Plugin? Instance { get; private set; }

    public override string Name => "backspin";

    public override Guid Id => Guid.Parse("8f0f7f0e-6a0b-4f0c-9d55-2b7a0f1b5c1e");

    public IEnumerable<PluginPageInfo> GetPages() =>
        [new PluginPageInfo { Name = "backspin", EmbeddedResourcePath = "Backspin.config.html" }];
}

public class ServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection services, IServerApplicationHost host)
    {
        services.AddSingleton<Outbox>();
        services.AddHostedService(provider => provider.GetRequiredService<Outbox>());
        services.AddHostedService<PlayRecorder>();
        services.AddHostedService<Worker>();
    }
}
