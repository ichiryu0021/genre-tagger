using System.Diagnostics;
using System.Drawing;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace GenreTagger;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        try
        {
            var layout = AppLayout.Resolve();
            AppLog.Init(layout.LogDir);
            AppLog.Write($"启动 exe={AppContext.BaseDirectory}");
            AppLog.Write($"布局 root={layout.Root} data={layout.DataDir} portable={layout.Portable}");

            var node = AppPaths.FindNode(layout);
            AppLog.Write($"node={node}");
            using var server = NodeServer.Start(node, layout);
            AppLog.Write($"服务就绪 {server.Url}");

            Application.Run(new MainForm(layout, server.Url));
            AppLog.Write("正常退出");
        }
        catch (Exception error)
        {
            AppLog.Write("致命错误：" + error);
            var logHint = AppLog.Path is { Length: > 0 } path ? $"\n\n日志文件：{path}" : string.Empty;
            MessageBox.Show(
                $"{error.Message}{logHint}",
                "曲风测算 · 启动失败",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }
}

/// <summary>应用布局：便携版（exe 旁边是 app\ 与 runtime\）或开发版（exe 在 shell\bin 下）。</summary>
internal sealed class AppLayout
{
    public required string Root { get; init; }
    public required string DataDir { get; init; }
    public required string ExeDir { get; init; }
    public required bool Portable { get; init; }

    public string LogDir => Path.Combine(DataDir, "logs");

    public static AppLayout Resolve()
    {
        var exeDir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        var fromEnv = Environment.GetEnvironmentVariable("GENRE_TAGGER_ROOT");
        if (!string.IsNullOrWhiteSpace(fromEnv) && File.Exists(Path.Combine(fromEnv, "src", "server.js")))
        {
            return new AppLayout
            {
                Root = Path.GetFullPath(fromEnv),
                DataDir = Path.Combine(exeDir, "data"),
                ExeDir = exeDir,
                Portable = true
            };
        }

        // 便携版：<exe 目录>\app\src\server.js
        var portableRoot = Path.Combine(exeDir, "app");
        if (File.Exists(Path.Combine(portableRoot, "src", "server.js")))
        {
            return new AppLayout
            {
                Root = portableRoot,
                DataDir = Path.Combine(exeDir, "data"),
                ExeDir = exeDir,
                Portable = true
            };
        }

        // 开发版：从 exe 目录向上找 src\server.js
        var dir = new DirectoryInfo(exeDir);
        for (var depth = 0; depth < 6 && dir != null; depth++)
        {
            if (File.Exists(Path.Combine(dir.FullName, "src", "server.js")))
            {
                return new AppLayout
                {
                    Root = dir.FullName,
                    DataDir = Path.Combine(dir.FullName, "data"),
                    ExeDir = exeDir,
                    Portable = false
                };
            }
            dir = dir.Parent;
        }

        throw new InvalidOperationException(
            $"找不到程序数据（缺少 app\\src\\server.js）。\n" +
            $"exe 所在目录：{exeDir}\n" +
            "请不要单独移动 exe，整个文件夹一起移动/复制。");
    }
}

internal static class AppLog
{
    private static readonly List<string> Pending = new();
    private static string? _path;

    public static string? Path => _path;

    public static void Init(string logDir)
    {
        try
        {
            Directory.CreateDirectory(logDir);
            _path = System.IO.Path.Combine(logDir, "startup.log");
            if (_path != null && File.Exists(_path) && new FileInfo(_path).Length > 512 * 1024)
            {
                File.Delete(_path);
            }
            foreach (var line in Pending) Write(line);
            Pending.Clear();
        }
        catch
        {
            // 日志写不了也不能影响启动
        }
    }

    public static void Write(string message)
    {
        var line = $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {message}";
        if (_path == null)
        {
            Pending.Add(line);
            return;
        }
        try
        {
            File.AppendAllText(_path, line + Environment.NewLine, Encoding.UTF8);
        }
        catch
        {
            // 忽略
        }
    }
}

internal static class AppPaths
{
    public static string FindNode(AppLayout layout)
    {
        var candidates = new List<string?>
        {
            Environment.GetEnvironmentVariable("GENRE_TAGGER_NODE"),
            Path.Combine(layout.ExeDir, "runtime", "node.exe"),
            Path.Combine(layout.Root, "runtime", "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe")
        };
        foreach (var candidate in candidates)
        {
            if (!string.IsNullOrWhiteSpace(candidate) && File.Exists(candidate)) return candidate!;
        }

        var where = WhereIs("node.exe");
        if (where != null) return where;

        throw new InvalidOperationException(
            "找不到 node.exe。\n" +
            "便携版请确认 runtime\\node.exe 还在；开发版请安装 Node.js 20+。");
    }

    public static string? FindFfmpeg(AppLayout layout)
    {
        var fromEnv = Environment.GetEnvironmentVariable("GENRE_TAGGER_FFMPEG");
        if (!string.IsNullOrWhiteSpace(fromEnv) && File.Exists(fromEnv)) return fromEnv;

        foreach (var candidate in new[]
        {
            Path.Combine(layout.ExeDir, "runtime", "ffmpeg.exe"),
            Path.Combine(layout.Root, "runtime", "ffmpeg.exe")
        })
        {
            if (File.Exists(candidate)) return candidate;
        }

        var found = WhereIs("ffmpeg.exe");
        if (found != null)
        {
            // WindowsApps 里的 ffmpeg 是应用执行别名（转发到商店应用），当普通 exe 传给 node 会失败。
            if (found.Contains(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase)) return null;
            return found;
        }
        return null;
    }

    private static string? WhereIs(string exe)
    {
        try
        {
            var info = new ProcessStartInfo("where.exe", exe)
            {
                RedirectStandardOutput = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using var process = Process.Start(info);
            if (process == null) return null;
            var text = process.StandardOutput.ReadToEnd();
            process.WaitForExit(3000);
            foreach (var line in text.Split('\n', StringSplitOptions.RemoveEmptyEntries))
            {
                var trimmed = line.Trim();
                if (trimmed.Length > 0 && File.Exists(trimmed)) return trimmed;
            }
        }
        catch
        {
            // 忽略
        }
        return null;
    }
}

internal sealed class NodeServer : IDisposable
{
    private readonly Process _process;
    private readonly StringBuilder _log = new();

    public string Url { get; }

    private NodeServer(Process process, string url)
    {
        _process = process;
        Url = url;
    }

    public string Tail(int lines = 20)
    {
        var all = _log.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
        return string.Join('\n', all.Skip(Math.Max(0, all.Length - lines)));
    }

    public static NodeServer Start(string node, AppLayout layout)
    {
        var info = new ProcessStartInfo(node, "src/server.js --port 0")
        {
            WorkingDirectory = layout.Root,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        info.Environment["GENRE_TAGGER_PARENT"] = Environment.ProcessId.ToString();
        info.Environment["GENRE_TAGGER_DATA"] = layout.DataDir;
        var ffmpeg = AppPaths.FindFfmpeg(layout);
        if (ffmpeg != null) info.Environment["GENRE_TAGGER_FFMPEG"] = ffmpeg;
        AppLog.Write($"ffmpeg={(ffmpeg ?? "(未找到，将使用 PATH)")}");

        var process = Process.Start(info) ?? throw new InvalidOperationException("无法启动后端进程（node.exe）。");
        var server = new NodeServer(process, string.Empty);
        var ready = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);

        process.OutputDataReceived += (_, args) =>
        {
            if (args.Data == null) return;
            server._log.AppendLine(args.Data);
            AppLog.Write("node: " + args.Data);
            var match = Regex.Match(args.Data, @"GENRE_TAGGER_PORT=(\d+)");
            if (match.Success) ready.TrySetResult(match.Groups[1].Value);
        };
        process.ErrorDataReceived += (_, args) =>
        {
            if (args.Data == null) return;
            server._log.AppendLine("[err] " + args.Data);
            AppLog.Write("node[err]: " + args.Data);
        };
        process.EnableRaisingEvents = true;
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        process.Exited += (_, _) => ready.TrySetException(new InvalidOperationException(
            $"后端服务提前退出（退出码 {SafeExitCode(process)}）。\n\n{server.Tail()}"));

        if (!ready.Task.Wait(TimeSpan.FromSeconds(60)))
        {
            server.Dispose();
            throw new InvalidOperationException($"后端服务启动超时。\n\n{server.Tail()}");
        }

        return new NodeServer(process, $"http://127.0.0.1:{ready.Task.Result}/");
    }

    private static string SafeExitCode(Process process)
    {
        try { return process.ExitCode.ToString(); } catch { return "?"; }
    }

    public void Dispose()
    {
        try
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit(3000);
            }
        }
        catch
        {
            // 关闭时忽略
        }
        _process.Dispose();
    }
}

internal sealed class MainForm : Form
{
    private readonly AppLayout _layout;
    private readonly string _url;
    private readonly UpdateConfig _update;
    private WebView2? _webView;

    public MainForm(AppLayout layout, string url)
    {
        _layout = layout;
        _url = url;
        _update = UpdateConfig.Load(layout.ExeDir, layout.Root);

        Text = "曲风测算 · Genre Tagger";
        BackColor = Color.FromArgb(8, 9, 13);
        KeyPreview = true;

        // 多显示器环境下 CenterScreen 可能把窗口放到负坐标的副屏上，这里显式按主屏居中。
        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1360, 900);
        var width = Math.Min(1400, Math.Max(960, area.Width - 80));
        var height = Math.Min(920, Math.Max(620, area.Height - 80));
        StartPosition = FormStartPosition.Manual;
        Bounds = new Rectangle(
            area.X + (area.Width - width) / 2,
            area.Y + (area.Height - height) / 2,
            width,
            height);
        MinimumSize = new Size(960, 620);

        Load += async (_, _) => await InitializeBrowserAsync();
        KeyDown += OnKeyDown;
    }

    private string UserDataFolder
    {
        get
        {
            var portable = Path.Combine(_layout.DataDir, "webview2");
            try
            {
                Directory.CreateDirectory(portable);
                return portable;
            }
            catch
            {
                var fallback = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "GenreTagger", "WebView2");
                Directory.CreateDirectory(fallback);
                return fallback;
            }
        }
    }

    private async Task InitializeBrowserAsync()
    {
        try
        {
            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(8, 9, 13)
            };
            Controls.Add(_webView);

            var environment = await CoreWebView2Environment.CreateAsync(null, UserDataFolder);
            await _webView.EnsureCoreWebView2Async(environment);

            var core = _webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = true;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = true;
            core.WebMessageReceived += OnWebMessageReceived;
            core.NavigationCompleted += (_, args) =>
            {
                if (!args.IsSuccess) AppLog.Write($"界面加载失败：{args.WebErrorStatus}");
            };
            core.Navigate(_url);
            AppLog.Write("WebView2 已加载界面");
        }
        catch (Exception error)
        {
            AppLog.Write("WebView2 初始化失败：" + error);
            ShowBrowserFallback(error);
        }

        // 后台检查更新，不阻塞启动
        _ = Task.Run(CheckForUpdatesAsync);
    }

    /// <summary>查 GitHub Releases，有新版本就问一句，同意就下载安装包覆盖安装。</summary>
    private async Task CheckForUpdatesAsync()
    {
        try
        {
            if (string.IsNullOrWhiteSpace(_update.Repo))
            {
                AppLog.Write("未配置更新源（version.json 缺 repo），跳过检查");
                return;
            }
            var release = await UpdateService.CheckAsync(_update, CancellationToken.None);
            if (release == null) return;
            if (IsDisposed) return;
            BeginInvoke(new Action(() =>
            {
                if (IsDisposed) return;
                var notes = (release.Notes ?? string.Empty).Trim();
                if (notes.Length > 400) notes = notes[..400] + "…";
                var message = $"发现新版本 v{release.Version}（当前 v{_update.Version}）。"
                    + (notes.Length > 0 ? $"\n\n更新内容：\n{notes}" : string.Empty)
                    + "\n\n现在下载并覆盖安装吗？（会先关闭程序，安装完自动重启）";
                var answer = MessageBox.Show(this, message, "曲风测算 · 有更新",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Information);
                if (answer == DialogResult.Yes) RunUpdate(release);
            }));
        }
        catch (Exception error)
        {
            AppLog.Write("检查更新失败：" + error.Message);
        }
    }

    private async void RunUpdate(ReleaseInfo release)
    {
        var installer = Path.Combine(Path.GetTempPath(), release.AssetName);
        using var form = new UpdateForm(release.Version.ToString());
        form.Show(this);
        try
        {
            AppLog.Write($"开始下载 {release.AssetUrl}");
            await UpdateService.DownloadAsync(release.AssetUrl, installer, form.Progress, form.Token);
            AppLog.Write($"下载完成 {installer}（{new FileInfo(installer).Length / 1024 / 1024} MB）");
        }
        catch (Exception error)
        {
            AppLog.Write("下载更新失败：" + error);
            form.Close();
            MessageBox.Show(this, $"下载失败：{error.Message}", "更新失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        form.Close();

        try
        {
            // 等本进程退出后再装，避免占用 exe；装完再把自己拉起来
            var exePath = Path.Combine(_layout.ExeDir, "曲风测算.exe");
            var command = $"/c ping -n 3 127.0.0.1 >nul & \"{installer}\" /SILENT /CLOSEAPPLICATIONS /NORESTART"
                + $" & ping -n 3 127.0.0.1 >nul & start \"\" \"{exePath}\"";
            Process.Start(new ProcessStartInfo("cmd.exe", command)
            {
                CreateNoWindow = true,
                UseShellExecute = false
            });
        }
        catch (Exception error)
        {
            MessageBox.Show(this, $"无法启动安装程序：{error.Message}", "更新失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        Close();
    }

    /// <summary>没有 WebView2 运行时的时候，退化成“用默认浏览器打开 + 这个小窗口守着后端服务”。</summary>
    private void ShowBrowserFallback(Exception error)
    {
        foreach (Control control in Controls) control.Dispose();
        Controls.Clear();

        Text = "曲风测算 · 浏览器模式";
        var panel = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 4,
            Padding = new Padding(24),
            BackColor = Color.FromArgb(16, 18, 26)
        };
        panel.RowStyles.Add(new RowStyle(SizeType.Absolute, 48));
        panel.RowStyles.Add(new RowStyle(SizeType.Absolute, 96));
        panel.RowStyles.Add(new RowStyle(SizeType.Absolute, 52));
        panel.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

        var title = new Label
        {
            Text = "已在默认浏览器中打开界面",
            ForeColor = Color.FromArgb(233, 237, 247),
            Font = new Font("Microsoft YaHei UI", 14F, FontStyle.Bold),
            AutoSize = true
        };
        var info = new Label
        {
            Text = $"内嵌浏览器（WebView2）不可用：{error.Message}\n" +
                   "功能完全一样，只是界面开在浏览器里。\n" +
                   "关闭本窗口即退出程序并停止后端服务。",
            ForeColor = Color.FromArgb(138, 146, 168),
            AutoSize = false,
            Dock = DockStyle.Fill
        };
        var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.LeftToRight };
        var reopen = new Button { Text = "重新打开界面", AutoSize = true, Height = 34 };
        var quit = new Button { Text = "关闭并退出", AutoSize = true, Height = 34 };
        reopen.Click += (_, _) => OpenInBrowser();
        quit.Click += (_, _) => Close();
        buttons.Controls.Add(reopen);
        buttons.Controls.Add(quit);

        panel.Controls.Add(title, 0, 0);
        panel.Controls.Add(info, 0, 1);
        panel.Controls.Add(buttons, 0, 2);
        Controls.Add(panel);

        OpenInBrowser();
    }

    private void OpenInBrowser()
    {
        try
        {
            Process.Start(new ProcessStartInfo(_url) { UseShellExecute = true });
        }
        catch (Exception error)
        {
            AppLog.Write("打开浏览器失败：" + error.Message);
        }
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        string type;
        try
        {
            using var doc = JsonDocument.Parse(args.WebMessageAsJson);
            type = doc.RootElement.TryGetProperty("type", out var value) ? value.GetString() ?? string.Empty : string.Empty;
        }
        catch
        {
            return;
        }

        if (type == "pick-folder")
        {
            AskFolder();
            return;
        }

        if (type == "open-data")
        {
            var dataDir = _layout.DataDir;
            Directory.CreateDirectory(dataDir);
            Process.Start(new ProcessStartInfo("explorer.exe", dataDir) { UseShellExecute = true });
            return;
        }

        if (type == "quit") Close();
    }

    private void AskFolder()
    {
        using var dialog = new FolderBrowserDialog
        {
            Description = "选择音乐目录（可多次添加）",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = false
        };
        if (dialog.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dialog.SelectedPath))
        {
            Post(new { type = "folder-picked", path = dialog.SelectedPath });
        }
    }

    private void Post(object payload)
    {
        _webView?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(payload));
    }

    private void OnKeyDown(object? sender, KeyEventArgs e)
    {
        if (_webView?.CoreWebView2 == null) return;
        if (e.KeyCode == Keys.F5)
        {
            _webView.CoreWebView2.Reload();
            e.Handled = true;
        }
        else if (e.KeyCode == Keys.F12)
        {
            _webView.CoreWebView2.OpenDevToolsWindow();
            e.Handled = true;
        }
        else if (e.Control && e.KeyCode == Keys.O)
        {
            AskFolder();
            e.Handled = true;
        }
    }
}
