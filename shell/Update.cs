using System.Net.Http;
using System.Text.Json;
using System.Windows.Forms;

namespace GenreTagger;

/// <summary>version.json：版本号 + 更新源（GitHub Releases）。</summary>
internal sealed class UpdateConfig
{
    public string Version { get; init; } = "0.0.0";
    public string Repo { get; init; } = "";
    public string AssetPattern { get; init; } = "GenreTagger-Setup-";
    public string TagPrefix { get; init; } = "v";
    public string? Homepage { get; init; }

    public static UpdateConfig Load(string exeDir, string appRoot)
    {
        foreach (var dir in new[] { exeDir, appRoot })
        {
            var file = Path.Combine(dir, "version.json");
            if (!File.Exists(file)) continue;
            try
            {
                var config = JsonSerializer.Deserialize<UpdateConfig>(
                    File.ReadAllText(file),
                    new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                if (config != null && !string.IsNullOrWhiteSpace(config.Repo)) return config;
            }
            catch (Exception error)
            {
                AppLog.Write($"读取 version.json 失败：{error.Message}");
            }
        }
        return new UpdateConfig();
    }

    public System.Version Current
    {
        get
        {
            return System.Version.TryParse(Version, out var parsed) ? parsed : new System.Version(0, 0, 0);
        }
    }
}

internal sealed record ReleaseInfo(Version Version, string AssetUrl, string AssetName, string HtmlUrl, string Notes);

internal static class UpdateService
{
    private static readonly HttpClient Http = CreateClient();

    private static HttpClient CreateClient()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("GenreTagger-Updater/1.0");
        client.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
        return client;
    }

    /// <summary>查 GitHub 最新 Release；没有更新或查不到都返回 null。</summary>
    public static async Task<ReleaseInfo?> CheckAsync(UpdateConfig config, CancellationToken token = default)
    {
        if (string.IsNullOrWhiteSpace(config.Repo)) return null;
        var url = $"https://api.github.com/repos/{config.Repo}/releases/latest";
        using var response = await Http.GetAsync(url, token);
        if (!response.IsSuccessStatusCode)
        {
            AppLog.Write($"检查更新：HTTP {(int)response.StatusCode}");
            return null;
        }
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(token));
        var root = doc.RootElement;

        var tag = root.TryGetProperty("tag_name", out var tagElement) ? tagElement.GetString() ?? "" : "";
        var versionText = tag.StartsWith(config.TagPrefix, StringComparison.OrdinalIgnoreCase)
            ? tag[config.TagPrefix.Length..]
            : tag;
        if (!Version.TryParse(versionText, out var version)) return null;
        var current = config.Current;
        if (version <= current) return null;

        string? assetUrl = null;
        string? assetName = null;
        if (root.TryGetProperty("assets", out var assets) && assets.ValueKind == JsonValueKind.Array)
        {
            foreach (var asset in assets.EnumerateArray())
            {
                var name = asset.TryGetProperty("name", out var nameElement) ? nameElement.GetString() ?? "" : "";
                if (!name.StartsWith(config.AssetPattern, StringComparison.OrdinalIgnoreCase)) continue;
                if (!name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) continue;
                assetUrl = asset.TryGetProperty("browser_download_url", out var urlElement) ? urlElement.GetString() : null;
                assetName = name;
                break;
            }
        }
        if (assetUrl == null || assetName == null) return null;

        var html = root.TryGetProperty("html_url", out var htmlElement) ? htmlElement.GetString() ?? "" : "";
        var notes = root.TryGetProperty("body", out var bodyElement) ? bodyElement.GetString() ?? "" : "";
        AppLog.Write($"检查更新：发现 v{version}（当前 v{current}）");
        return new ReleaseInfo(version, assetUrl, assetName, html, notes);
    }

    public static async Task DownloadAsync(string url, string targetFile, IProgress<int>? progress, CancellationToken token)
    {
        using var response = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, token);
        response.EnsureSuccessStatusCode();
        var total = response.Content.Headers.ContentLength ?? 0;
        await using var source = await response.Content.ReadAsStreamAsync(token);
        await using var target = File.Create(targetFile);
        var buffer = new byte[81920];
        long read = 0;
        int count;
        while ((count = await source.ReadAsync(buffer, token)) > 0)
        {
            await target.WriteAsync(buffer.AsMemory(0, count), token);
            read += count;
            if (total > 0) progress?.Report((int)(read * 100 / total));
        }
    }
}

/// <summary>下载进度窗口。</summary>
internal sealed class UpdateForm : Form
{
    private readonly ProgressBar _bar = new() { Dock = DockStyle.Top, Height = 22, Minimum = 0, Maximum = 100 };
    private readonly Label _label = new()
    {
        Dock = DockStyle.Top,
        Height = 56,
        TextAlign = ContentAlignment.MiddleLeft,
        ForeColor = Color.FromArgb(233, 237, 247)
    };
    private readonly CancellationTokenSource _cancel = new();

    public UpdateForm(string version)
    {
        Text = "正在更新 · 曲风测算";
        Width = 520;
        Height = 170;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterParent;
        BackColor = Color.FromArgb(16, 18, 26);
        _label.Text = $"正在下载 v{version} …";
        Controls.Add(_bar);
        Controls.Add(_label);
        Controls.Add(new Label
        {
            Dock = DockStyle.Bottom,
            Height = 42,
            Text = "下载完成后会自动覆盖安装并重启。",
            ForeColor = Color.FromArgb(138, 146, 168),
            TextAlign = ContentAlignment.MiddleLeft
        });
        FormClosing += (_, _) => _cancel.Cancel();
    }

    public IProgress<int> Progress => new Progress<int>((value) =>
    {
        var clamped = Math.Clamp(value, 0, 100);
        if (IsDisposed) return;
        _bar.Value = clamped;
        _label.Text = $"正在下载 … {clamped}%";
    });

    public CancellationToken Token => _cancel.Token;
}
