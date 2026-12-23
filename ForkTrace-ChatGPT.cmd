@echo off
cd /d "%~dp0"
title ForkTrace - ChatGPT
node integrations\shared\endpoint.mjs --check
if errorlevel 1 goto done
echo.
echo ChatGPT Plugins:  +  / Add custom MCP server
echo Name: ForkTrace
echo Description: Inspect an isolated login demo, review rollback lessons and preview file changes.
echo Connection: HTTPS   Authentication: None
echo Keep your private demo URL secret.
echo.
choice /C YN /M "Copy demo URL to clipboard and open ChatGPT Plugins"
if errorlevel 2 goto done
powershell.exe -NoProfile -Command "$v=node integrations/shared/endpoint.mjs; if ($LASTEXITCODE -ne 0) {exit 1}; Set-Clipboard -Value $v"
if errorlevel 1 goto done
explorer.exe https://chatgpt.com/plugins
:done
pause
