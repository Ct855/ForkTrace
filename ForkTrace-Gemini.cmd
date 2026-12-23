@echo off
cd /d "%~dp0"
title ForkTrace - Gemini MCP demo
echo This opens a 60-minute public Cloudflare tunnel to an isolated demo.
echo Keep the generated URL private. Press Ctrl+C to stop.
if not exist dist\tools\cloudflared.exe (
 echo Missing dist\tools\cloudflared.exe
 pause
 exit /b 1
)
if not exist dist\core\src\index.js call pnpm build
node integrations\gemini\desktop.mjs --tunnel
if errorlevel 1 pause
