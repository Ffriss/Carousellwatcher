# Starts the Carousell watcher service (keeps running; logs to watcher.log).
# Usage:  powershell -ExecutionPolicy Bypass -File start-watcher.ps1
#         powershell -ExecutionPolicy Bypass -File start-watcher.ps1 -Docker      # n8n runs in Docker
#         powershell -ExecutionPolicy Bypass -File start-watcher.ps1 -ShowWindow  # show Chrome to tick a Cloudflare check
param([switch]$Docker, [switch]$ShowWindow)

Set-Location $PSScriptRoot
if (-not (Test-Path node_modules)) { npm install --no-fund --no-audit }
if ($Docker)     { $env:HOST = '0.0.0.0' }
if ($ShowWindow) { $env:SHOW_WINDOW = '1' }
node server.mjs *>> watcher.log
