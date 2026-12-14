# 曲风测算 · Genre Tagger

> 本仓库 fork 自 [LBN 的 Genre Police AutoVJ](https://github.com/lbnandy/genre-police-autovj)，
> 但内容是**独立的曲风标注工具**，与上游的 VJ 播放器代码无关；
> 只复用其 Discogs-EffNet 曲风模型与判定规则（见文末「来源与许可」）。

把本地音乐文件的曲风「算出来」并写回元数据的小工具。

![界面](docs/screenshot.png)

曲风判定完全沿用两个参考项目的方案：

| 来源 | 用到的部分 |
| --- | --- |
| [VJprg](file:///D:/Project/VJprg)（VJVision）`src/genre/*` | Discogs-EffNet bsdynamic 400 类 ONNX 模型、16 kHz Mel 前端、`1 / 0.35 / 0.15` 家族加分合成、Discogs 类别 → 视觉家族/细分主题的映射（`discogs_labels.h`、`genre_family.cpp`） |
| [genre-police-autovj](https://github.com/lbnandy/genre-police-autovj) `vendor/genre-police/src/*`、`packages/*.cjs` | `audio-genre-model.js` 的整曲分窗（32768 采样 / 步长 15872）与激活值均值聚合、`genre-classifier.js` 的标签规则、`genre-localization.js` 的审校英文名、在线目录查询（Apple / Deezer）、AutoVJ 的「标签 > 在线 > 本地 AI + 置信度阈值」证据优先级 |

> 换句话说：**模型与聚合数学来自 VJprg / genre-police，证据优先级与阈值来自 AutoVJ**，两者本来就是同一套（VJprg 的 C++ 是 genre-police JS 的移植）。本工具把 JS 版原样 vendor 进来直接调用，保证和参考实现同源、同数值。

## 它能做什么

- **范围**：目录（默认递归子目录）、单个音频文件、`.txt` / `.m3u` / `.m3u8` 列表，可以混着给。
- **测算**：整曲解码 → 16 kHz 单声道 → Mel → ONNX 分窗推理 → 400 类激活均值 → 视觉主题聚合分。
- **在线佐证**（可选）：Apple Music 目录（Deezer 需 `--deezer` 手动开），只发歌名/艺人/专辑，不上传音频。
- **写入**：`GENRE` 标签。**默认只预演**，只有显式打开「写入」才会动文件；每次写入前把原标签记进 `data/backups/<运行ID>.jsonl`，可一键回滚。
- **报告**：每次运行都会生成 JSON + CSV（UTF-8 BOM，Excel 可直接打开）。

## 判定规则（写什么）

沿用 genre-police 的稳定阈值（`STABLE_MIN_CONFIDENCE = 0.18`、`STABLE_MIN_MARGIN = 0.015`）：

1. AI 冠军置信度与领先幅度都够，且不是泛类 → 写**细分风格**（如 `Tech House`）；模型本身给的就是一级大流派时写大流派（如 `Techno`）。
2. AI 不够稳（或用 `--offline` 之外还查到了更具体的在线结果）→ 采用在线目录的**track 级**具体曲风。
3. AI 不够稳、也没有在线具体结果 → 回落到该结果所属的**一级大流派**（如 `House`、`Trance`）。这正是「置信度低就写大流派」的行为。
4. 都没有（全静音 / 太短 / 被 RMS 门槛过滤光）→ 不写，标为「未定 / 待复核」。

另外两条修正：

- **泛类提升**：Discogs 的 `Electronic` 大类会把一堆互不相关的风格融成一个桶，有时压过真正的细分结果。若冠军是 `electronic`/`edm`/`dance` 这类泛类，而存在分数 ≥ 冠军 50% 的具体风格，则改用该具体风格（报告里会写明「泛类提升」）。
- **不下结论**：若最终仍只有本地 AI 结果、且置信度低于 0.18（genre-police 的稳定阈值），则宁可不写——把噪声写进曲库比留空更糟。这类文件在报告里状态为「未定」。
- **待复核标记**（最后手段）：只有**连一级大流派都拿不准**时才打——置信度 < 24% 且最近的其它家族只差 < 3%。绝大多数文件不会有这个标记。
- **细分风格 vs 大流派**：细分要「特征明确」才写（置信度 ≥ 40% 且与最近的其它家族拉开 ≥ 5%），否则自动回落到一级大流派。所以弱信号歌曲得到的是 `House` 而不是硬猜一个 `Progressive House`。

  实测（约 4700 首的私有曲库，抽 62 首）：细分 **13%** / 大流派 **68%** / 未定 **19%**，待复核只有 **6%**（最初版本是 48%）。

- **冲突标记**：原标签能归类且与新结果不在同一大流派时标「冲突」，只影响报告，不阻止写入。
- **在线不一致**：在线目录给出具体曲风、但与 AI 结果不在同一大流派时标「在线不一致」，提示人工复核（结论仍按稳定 AI 优先）。

## 安装

需要 Windows 10/11 x64，以及：

- **Node.js 20+**（本机测试用 24.19）
- **ffmpeg**（`PATH` 里能找到，或用 `GENRE_TAGGER_FFMPEG` 指到 exe）
- 可选：**.NET 8 Desktop Runtime**（只有桌面外壳需要，本机已自带）

```powershell
cd genre-tagger
npm install
node src/cli.js doctor
```

`doctor` 会检查 ffmpeg、模型文件、onnxruntime / taglib 是否就绪。

## 三种用法

### 0. 安装包（推荐给最终用户）

`dist\installer\GenreTagger-Setup-<版本>.exe` 是 Inno Setup 打的安装包：

- 默认装到 `%LOCALAPPDATA%\Programs\GenreTagger`，**不需要管理员权限**
- 自带 Node / ffmpeg / 模型，装完即可用
- 用户数据（`data\` 下的报告与备份）**升级时不覆盖**
- 卸载只删程序，`data\` 保留

构建：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1
```

### 自动更新

程序启动后会在后台查 GitHub 最新 Release（源在 `version.json` 的 `repo` 字段），
发现新版本会弹窗询问；同意后下载 `GenreTagger-Setup-*.exe`、静默覆盖安装并重启。

发新版本时：改 `version.json` 的 `version` → `build-installer.ps1` → 在 GitHub 建一个
`v<版本>` 的 Release，把安装包传上去即可（tag 必须带 `v` 前缀）。

### 1. 免安装版（推荐，双击即用）

`dist\曲风测算\` 是打包好的独立程序，**不需要装 Node.js / ffmpeg / .NET**：

```
dist\曲风测算\
  曲风测算.exe          ← 双击这个
  runtime\node.exe      Node 运行时
  runtime\ffmpeg.exe    音频解码
  app\                  程序本体（模型也在里面）
  data\                 首次运行时自动创建：报告 / 备份 / 日志
  使用说明.txt
```

同目录的 `曲风测算-portable.zip` 是压缩包版，拷到别的机器解压即用（整个文件夹一起拷）。
重新打包：`powershell -ExecutionPolicy Bypass -File scripts\build-portable.ps1 -Zip`

启动失败时先看 `data\logs\startup.log`；如果系统缺 WebView2 运行时，程序会自动改用默认浏览器打开界面。

### 2. 开发模式桌面外壳（WebView2）

```powershell
# 第一次先构建（需要 .NET 8 SDK）
dotnet build shell -c Release
# 之后直接运行
shell\bin\Release\net8.0-windows\GenreTagger.exe
```

也可双击 `启动桌面版.cmd`（有免安装版时直接启动它）。外壳会自己拉起 Node 服务（随机端口）、内嵌 WebView2 显示界面，关窗时结束服务进程。

界面里可以：粘贴/浏览目录 → 统计数量 → 勾选「写入 GENRE 标签」→ 开始分析；实时看进度、每首的曲风/置信度/原标签/用时，点任意一行看判定依据（含 AI 前 5 名和 Discogs 原始类别分）；完成后导出 CSV/JSON 或一键回滚。

### 3. 浏览器界面

```powershell
npm start          # 默认 http://127.0.0.1:7788
```

和桌面壳是同一个界面，只是用浏览器打开。

### 4. 命令行

```powershell
# 只分析、只比对，不写任何文件（推荐先这样跑一批）
node src/cli.js compare "D:\Music\Library" --limit 50

# 真正写入（写入前自动备份）
node src/cli.js run "D:\Music\新到" --write

# 用列表文件、只处理没有标签的、离线
node src/cli.js run "D:\lists\本周.m3u" --write --only-missing --offline

# 回滚上一次
node src/cli.js restore latest
```

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--write` | 真写入（不加就是预演） |
| `--offline` | 不查在线目录，纯本地 AI |
| `--deezer` | 额外启用 Deezer 专辑曲风 |
| `--only-missing` | 只处理没有 GENRE 的文件 |
| `--limit N` | 只处理前 N 首（试跑） |
| `--no-recursive` | 目录不递归 |
| `--filter 正则` / `--exclude 正则` | 按路径过滤 |
| `--batch N` / `--threads N` | ONNX 批大小 / 线程数 |

## 目录与产物

```
data/
  backups/<运行ID>.jsonl   写入前的原标签快照（restore 用）
  reports/<运行ID>.json    每次运行的完整结果（含每首的 AI 前 5 名、Discogs 类别分、判定依据）
  reports/<运行ID>.csv     同样的表格版
  cache/                   在线目录查询缓存（7 天）
  tmp/                     解码中间文件（自动清理）
```

## 支持格式

- 分析（解码）：mp3、flac、m4a/aac、wav、aiff/aifc、ogg/opus、wma 等 ffmpeg 能解的格式
- 写标签：mp3(ID3v2)、flac/ogg(Vorbis)、m4a(MP4)、wav(ID3)、aiff(ID3) —— 由 TagLib# 负责；`.aac` 裸流不写
- 只读不写：以上之外的容器仍会分析并进报告

## 性能参考

- 5.5 分钟 FLAC：解码 ~0.4 s + 推理 ~2.1 s（批 8、单线程）
- 整库 4122 首单线程约 2 小时；界面会显示 ETA

## 实测（只读比对）

在一个约 4700 首的私有曲库里做分层抽样（按顶层分类目录，每类随机抽 2 首），**不写任何文件**，
再用 `scripts/validate.js` 把结果和目录语义比对：

```powershell
# 目录名 → 期望曲风的映射自己写一份，格式见脚本注释
node scripts/validate.js "D:\Music\Library" --per 2 --expect my-expect.json
```

- 每类抽 2 首（69 首）：**一级大流派命中 50/69 = 72.5%**
- 未命中的多数是近亲分歧（`tech-trance` ↔ `techno`、`hard-trance` ↔ `hard-techno`），
  以及本身就是“感觉”而非流派的目录名
- 置信度 < 0.18 的直接标「未定」不写，避免污染

> 注意：目录名是 DJ 自己的分类习惯，不等于金标准；这个数字用来横向比较参数改动，
> 不是“准确率”的绝对结论。

## 已知限制

- 模型只有 400 个 Discogs 类别，对「psytrance / trance」「hard techno / techno」这类近亲的区分靠不住的，报告里会标「待复核」。
- 很短的片段（几十秒）结论会不稳；建议整曲分析。
- 在线查询用歌名+艺人匹配（`scoreTrackCandidate` 打分，Apple 优先），冷门 / 白牌 / bootleg 基本查不到，不影响本地 AI 结果。
- 写入会重写标签区但不重新编码；对某些非标准容器（少见）TagLib 可能失败，失败会进报告且不动原文件。

## 来源与许可

- `vendor/genre-police/**`：来自 [genre-police-autovj](https://github.com/lbnandy/genre-police-autovj)（其上游为 [Genre Police Visualizer](https://github.com/lbnandy/genre-police-visualizer)），MIT，见 `vendor/genre-police/LICENSE`。
- `assets/models/discogs-effnet-bsdynamic-1.onnx`：Essentia Discogs-EffNet（Music Technology Group, UPF），模型权重为非商业许可，见 `assets/models/ESSENTIA-MODELS-LICENSE.txt`。**请勿用于商业用途**。
- 曲风 → 视觉家族的映射与 `1/0.35/0.15` 聚合来自 VJprg（MIT）。
- 本工具自身代码：随你使用。

