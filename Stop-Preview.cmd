@echo off
cd /d "%~dp0"
powershell.exe -NoProfile -Command "$url=[uri](Get-Content -LiteralPath 'demo-url.log' -First 1); if ($url.Host -ne '127.0.0.1') {exit 1}; $listener=Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $url.Port -State Listen -ErrorAction SilentlyContinue; if ($listener) { $process=Get-CimInstance Win32_Process -Filter ('ProcessId='+$listener.OwningProcess); if($process.Name -eq 'node.exe' -and $process.CommandLine -match 'demo/server.mjs$') {Stop-Process -Id $process.ProcessId} }"
