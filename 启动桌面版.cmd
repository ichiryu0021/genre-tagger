@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
rem This launcher must stay ASCII-only: cmd.exe parses .cmd bytes in the OEM
rem code page, and UTF-8 Chinese bytes can swallow the following backslash.
if not exist "dist" goto missing
for /d %%D in ("dist\*") do (
  for %%F in ("%%~fD\*.exe") do (
    start "" "%%~fF"
    exit /b 0
  )
)
:missing
echo Portable build not found under dist\
echo Build it with:
echo   powershell -ExecutionPolicy Bypass -File scripts\build-portable.ps1 -Zip
pause
exit /b 1
