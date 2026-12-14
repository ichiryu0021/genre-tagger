# 打包免安装版（PowerShell 5.1 / 7 均可）
# 用法：powershell -ExecutionPolicy Bypass -File scripts\build-portable.ps1 [-Zip]
param([switch]$Zip)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$name = '曲风测算'
$dst = Join-Path $root "dist\$name"
$publish = Join-Path $root 'dist\_publish'
$cache = Join-Path $root 'packaging'

Write-Host '== 1/5 找运行时二进制 =='
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (-not (Test-Path $node)) { throw "找不到 node.exe：$node" }
$ffmpegCache = Join-Path $cache 'ffmpeg.exe'

# 模型：17MB 的 onnx 不入库，本地没有就从上游仓库下载
$model = Join-Path $root 'assets\models\discogs-effnet-bsdynamic-1.onnx'
if (-not (Test-Path $model)) {
    $modelUrl = 'https://raw.githubusercontent.com/lbnandy/genre-police-autovj/main/vendor/genre-police/assets/models/discogs-effnet-bsdynamic-1.onnx'
    Write-Host '   模型：本地缺失，从上游仓库下载（约 17 MB）'
    try {
        Invoke-WebRequest -Uri $modelUrl -OutFile $model -UseBasicParsing
    } catch {
        throw "下载模型失败：$($_.Exception.Message)。也可以手动把 discogs-effnet-bsdynamic-1.onnx 放到 assets\models\"
    }
}

# ffmpeg 来源优先级：环境变量 > packaging 缓存 > 现有 dist > PATH（排除 WindowsApps 商店别名）
$fromPath = $null
$cmd = Get-Command ffmpeg.exe -ErrorAction SilentlyContinue
if ($cmd -and $cmd.Source -and $cmd.Source -notlike '*\WindowsApps\*') { $fromPath = $cmd.Source }
$candidates = @($env:GENRE_TAGGER_FFMPEG, $ffmpegCache, (Join-Path $dst 'runtime\ffmpeg.exe'), $fromPath) |
    Where-Object { $_ -and (Test-Path $_) }
$ffmpeg = $candidates | Select-Object -First 1
if (-not $ffmpeg) {
    throw '需要真正的 ffmpeg.exe。设置环境变量 GENRE_TAGGER_FFMPEG 指到它，或把 ffmpeg.exe 放到 packaging\ 下。'
}
New-Item -ItemType Directory -Force -Path $cache | Out-Null
if ($ffmpeg -ne $ffmpegCache) { Copy-Item $ffmpeg $ffmpegCache -Force }
Write-Host "   node:   $node"
Write-Host "   ffmpeg: $ffmpeg"

Write-Host '== 2/5 编译外壳（自包含单文件） =='
& dotnet publish (Join-Path $root 'shell') -c Release -r win-x64 --self-contained true `
    -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=none `
    -o $publish
if ($LASTEXITCODE -ne 0) { throw 'dotnet publish 失败' }

Write-Host '== 3/5 组装目录 =='
# 重建时保留用户数据（报告 / 备份 / 缓存都在 data 下）
$dataBackup = $null
if (Test-Path (Join-Path $dst 'data')) {
    $dataBackup = Join-Path $root 'dist\_data_keep'
    Remove-Item -Recurse -Force $dataBackup -ErrorAction SilentlyContinue
    Move-Item (Join-Path $dst 'data') $dataBackup -Force
}
Remove-Item -Recurse -Force $dst -ErrorAction SilentlyContinue
if (Test-Path $dst) { throw "无法清空 $dst（是不是程序还在运行？先关掉再打包）" }
New-Item -ItemType Directory -Force -Path (Join-Path $dst 'runtime'), (Join-Path $dst 'app') | Out-Null
Copy-Item (Join-Path $publish 'GenreTagger.exe') (Join-Path $dst "$name.exe") -Force
Copy-Item $node (Join-Path $dst 'runtime\node.exe') -Force
Copy-Item $ffmpegCache (Join-Path $dst 'runtime\ffmpeg.exe') -Force

foreach ($dir in 'src', 'web', 'vendor', 'assets') {
    Copy-Item -Recurse -Force (Join-Path $root $dir) (Join-Path $dst "app\$dir")
}
Copy-Item (Join-Path $root 'package.json') (Join-Path $dst 'app\package.json') -Force
Copy-Item -Recurse -Force (Join-Path $root 'node_modules') (Join-Path $dst 'app\node_modules')

Write-Host '== 4/5 裁剪原生库（只留 Windows x64） =='
$onnx = Join-Path $dst 'app\node_modules\onnxruntime-node\bin\napi-v6'
foreach ($drop in 'darwin', 'linux', 'win32\arm64') {
    Remove-Item -Recurse -Force (Join-Path $onnx $drop) -ErrorAction SilentlyContinue
}
foreach ($dll in 'DirectML.dll', 'dxcompiler.dll') {
    Remove-Item -Force (Join-Path $onnx "win32\x64\$dll") -ErrorAction SilentlyContinue
}

Copy-Item (Join-Path $cache '使用说明.txt') (Join-Path $dst '使用说明.txt') -Force -ErrorAction SilentlyContinue
if (Test-Path (Join-Path $root 'version.json')) {
    Copy-Item (Join-Path $root 'version.json') (Join-Path $dst 'version.json') -Force
}
if ($dataBackup -and (Test-Path $dataBackup)) {
    Move-Item $dataBackup (Join-Path $dst 'data') -Force
    Write-Host '   已保留原有的 data 目录（报告 / 备份）'
}
Remove-Item -Recurse -Force $publish -ErrorAction SilentlyContinue

$size = [math]::Round((Get-ChildItem $dst -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1)
Write-Host "== 5/5 完成：$dst（$size MB） =="

if ($Zip) {
    $zip = Join-Path $root "dist\$name-portable.zip"
    Remove-Item -Force $zip -ErrorAction SilentlyContinue
    & tar.exe -a -c -f $zip -C (Join-Path $root 'dist') $name
    Write-Host "已打包：$zip"
}
