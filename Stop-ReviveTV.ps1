# Stops ReviveTV: the server, the overlay renderer and any conversion still running.

$root = $PSScriptRoot
$app  = Join-Path $root 'App\server.js'

# server (node.exe running App\server.js from this folder)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like "*$app*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# overlay renderer (stays alive while the server runs)
$ov = Join-Path $root 'App\tools\overlay-render.exe'
Get-Process overlay-render -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $ov } | Stop-Process -Force -ErrorAction SilentlyContinue

# leftover conversions (ffmpeg / yt-dlp started by the server: they write to the "pipe:1" output)
Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe' OR Name='yt-dlp.exe'" |
    Where-Object { $_.CommandLine -match 'pipe:1|googlevideo' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

"$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') stopped" | Add-Content -Path (Join-Path $root 'startup.log') -Encoding UTF8
