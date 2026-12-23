@echo off
cd /d "%~dp0"
node integrations\shared\handoff.mjs
if errorlevel 1 goto done
choice /C YN /M "Copy the displayed demo summary to clipboard"
if errorlevel 2 goto done
powershell.exe -NoProfile -Command "Set-Clipboard -Value (Get-Content -LiteralPath 'dist/ForkTrace-Context.md' -Encoding UTF8 -Raw)"
:done
pause
