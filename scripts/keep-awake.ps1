# 跑批期间的电源守卫：阻止系统休眠与息屏。
# 用法：powershell -ExecutionPolicy Bypass -File scripts\keep-awake.ps1 [-MaxMinutes 300]
param([int]$MaxMinutes = 300)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class PowerGuard {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint flags);
    public const uint ES_CONTINUOUS      = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;
    public const uint ES_DISPLAY_REQUIRED = 0x00000002;
}
"@

$flags = [PowerGuard]::ES_CONTINUOUS -bor [PowerGuard]::ES_SYSTEM_REQUIRED -bor [PowerGuard]::ES_DISPLAY_REQUIRED
$deadline = (Get-Date).AddMinutes($MaxMinutes)
$misses = 0
Write-Host "电源守卫已启动（最长 $MaxMinutes 分钟）：禁止休眠 / 息屏"

while ((Get-Date) -lt $deadline) {
    [void][PowerGuard]::SetThreadExecutionState($flags)

    $running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*cli.js*' }
    if ($running) { $misses = 0 } else { $misses += 1 }

    # 连续三次没看到跑批进程就收工（避免启动瞬间的竞态）
    if ($misses -ge 3) { Write-Host "跑批进程已结束，守卫退出"; break }
    Start-Sleep -Seconds 30
}

[void][PowerGuard]::SetThreadExecutionState([PowerGuard]::ES_CONTINUOUS)
Write-Host "已恢复系统默认电源策略"
