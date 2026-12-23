@echo off
cd /d "%~dp0"
title ForkTrace Demo
echo Starting ForkTrace local demo...
if not exist dist\core\src\index.js call pnpm build
node demo\server.mjs --open
if errorlevel 1 pause
