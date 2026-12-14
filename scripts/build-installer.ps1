# 打安装包：先打便携版，再用 Inno Setup 编译成 Setup.exe
# 用法：powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1 [-SkipPortable]
param([switch]$SkipPortable)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$versionFile = Join-Path $root 'version.json'
if (-not (Test-Path $versionFile)) { throw "缺少 version.json" }
$version = (Get-Content $versionFile -Raw | ConvertFrom-Json).version
Write-Host "== 版本 $version =="

if (-not $SkipPortable) {
    & powershell -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\build-portable.ps1')
    if ($LASTEXITCODE -ne 0) { throw '便携版打包失败' }
}

$src = Join-Path $root 'dist\曲风测算'
if (-not (Test-Path (Join-Path $src '曲风测算.exe'))) { throw "缺少 $src\曲风测算.exe" }
Copy-Item $versionFile (Join-Path $src 'version.json') -Force

$iscc = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
    (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'),
    "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) {
    throw '找不到 ISCC.exe。装一下 Inno Setup 6：winget install JRSoftware.InnoSetup'
}

$iss = Join-Path $root 'installer\genre-tagger.iss'
New-Item -ItemType Directory -Force -Path (Join-Path $root 'dist\installer') | Out-Null
Write-Host '== 编译安装包 =='
& $iscc "/DAppVersion=$version" $iss
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup 编译失败' }

$setup = Join-Path $root "dist\installer\GenreTagger-Setup-$version.exe"
if (-not (Test-Path $setup)) { throw "没有生成 $setup" }
$size = [math]::Round((Get-Item $setup).Length / 1MB, 1)
Write-Host "== 完成：$setup（$size MB） =="
