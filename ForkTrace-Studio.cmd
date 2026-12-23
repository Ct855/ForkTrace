@echo off
cd /d "%~dp0"
title ForkTrace Studio
if not exist dist\core\src\index.js call pnpm build
node studio\server.mjs --open
if errorlevel 1 pause
