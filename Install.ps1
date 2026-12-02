# ReviveTV setup (Windows 10/11).
# Run it from PowerShell in the project folder:
#     powershell -ExecutionPolicy Bypass -File .\Install.ps1
# You can run it again at any time: it skips what is already there and updates yt-dlp.
# It asks before downloading programs or changing Windows settings
# (-NoPrompt accepts the default choices; -FilesOnly installs only inside the project folder,
# without firewall rules, shortcuts or automatic startup).

param([switch]$NoPrompt, [switch]$FilesOnly)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'      # downloads are much faster without the progress bar
$root  = $PSScriptRoot
$tools = Join-Path $root 'tools'
$app   = Join-Path $root 'App'
New-Item -ItemType Directory -Force $tools | Out-Null

function Write-Step($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Write-Ok($t) { Write-Host "   OK  $t" -ForegroundColor Green }
function Write-Warn($t) { Write-Host "   !!  $t" -ForegroundColor Yellow }
function Confirm-Choice($question, [bool]$default = $true) {
    if ($NoPrompt) { return $default }
    $s = if ($default) { '[Y/n]' } else { '[y/N]' }
    $r = Read-Host "   $question $s"
    if (-not $r) { return $default }
    return $r -match '^(y|yes)$'
}
function Get-Download($url, $file) {
    Write-Host "   downloading $url ..."
    Invoke-WebRequest -Uri $url -OutFile $file -UseBasicParsing
}

Write-Host 'ReviveTV - setup' -ForegroundColor White

# ------------------------------------------------------------------ Node.js
Write-Step 'Node.js (version 22 or later is required)'
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$ver = if ($node) { [int](((& $node --version) -replace '^v', '').Split('.')[0]) } else { 0 }
if ($ver -ge 22) { Write-Ok "Node.js $(& $node --version) ($node)" }
else {
    if ($node) { Write-Warn "Node.js $(& $node --version) is too old" } else { Write-Warn 'Node.js not found' }
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if ($winget -and (Confirm-Choice 'Install it with winget (Node.js LTS, from the official source)?')) {
        & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
        Write-Host '   Node.js installed: close and reopen PowerShell, then run Install.ps1 again.' -ForegroundColor White
        exit 0
    }
    Write-Host '   Install Node.js LTS from https://nodejs.org and then run Install.ps1 again.' -ForegroundColor White
    exit 1
}

# ------------------------------------------------------------------ ffmpeg
Write-Step 'ffmpeg (converts videos to the format the TV understands)'
$ff = @((Join-Path $tools 'ffmpeg\bin\ffmpeg.exe'), (Join-Path $tools 'ffmpeg.exe'), (Get-Command ffmpeg.exe -ErrorAction SilentlyContinue).Source) |
    Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if ($ff) { Write-Ok $ff }
elseif (Confirm-Choice 'Download ffmpeg (BtbN GPL build from GitHub, about 150 MB)?') {
    $zip = Join-Path $tools 'ffmpeg.zip'; $tmp = Join-Path $tools 'ffmpeg-tmp'
    Get-Download 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' $zip
    Expand-Archive $zip $tmp -Force
    $bin = Get-ChildItem $tmp -Recurse -Filter ffmpeg.exe | Select-Object -First 1
    New-Item -ItemType Directory -Force (Join-Path $tools 'ffmpeg\bin') | Out-Null
    foreach ($x in 'ffmpeg.exe', 'ffprobe.exe') { Copy-Item (Join-Path $bin.DirectoryName $x) (Join-Path $tools 'ffmpeg\bin') -Force }
    Remove-Item $zip, $tmp -Recurse -Force
    Write-Ok (Join-Path $tools 'ffmpeg\bin\ffmpeg.exe')
} else { Write-Warn 'without ffmpeg no video will play: put it in tools\ffmpeg\bin or on the PATH' }

# ------------------------------------------------------------------ yt-dlp
Write-Step 'yt-dlp (finds the videos on YouTube, Twitch, RaiPlay, La7)'
$yt = Join-Path $tools 'yt-dlp.exe'
if (Test-Path $yt) {
    Write-Host '   updating yt-dlp...'
    try { & $yt -U 2>&1 | Select-Object -Last 1 | ForEach-Object { Write-Host "   $_" } } catch { Write-Warn "update failed: $($_.Exception.Message)" }
    Write-Ok $yt
} elseif (Confirm-Choice 'Download yt-dlp (from GitHub, about 18 MB)?') {
    Get-Download 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' $yt
    Write-Ok $yt
} else { Write-Warn 'without yt-dlp, YouTube, Twitch, RaiPlay and La7 will not work' }

# ------------------------------------------------------------------ overlay graphics
Write-Step 'On-screen graphics (overlay-render.exe)'
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$ovExe = Join-Path $app 'tools\overlay-render.exe'
if (-not (Test-Path $csc)) { Write-Warn ".NET Framework 4 not found ($csc): on-screen graphics will not be available" }
else {
    & $csc /nologo /optimize /target:exe /platform:x64 "/r:$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\System.Web.Extensions.dll" /r:System.Drawing.dll "/out:$ovExe" (Join-Path $app 'tools\overlay-render.cs')
    if ($LASTEXITCODE) { Write-Warn 'compilation failed' } else { Write-Ok $ovExe }
}

# ------------------------------------------------------------------ configuration and folders
Write-Step 'Configuration'
$cfg = Join-Path $app 'config.json'
if (-not (Test-Path $cfg)) { Copy-Item (Join-Path $app 'config.example.json') $cfg; Write-Ok 'created App\config.json (you can edit it at any time)' }
else { Write-Ok 'App\config.json already exists' }
$conf = Get-Content $cfg -Raw | ConvertFrom-Json
$media = if ($conf.mediaDir) { $conf.mediaDir } else { 'Media' }
if (-not [IO.Path]::IsPathRooted($media)) { $media = Join-Path $root $media }
$libs = if ($conf.libraries) { @($conf.libraries) } else { @('Movies', 'TV Shows') }
foreach ($l in $libs) { New-Item -ItemType Directory -Force (Join-Path $media $l) | Out-Null }
Write-Ok "video folder: $media ($($libs -join ', '))"
$httpPort = if ($conf.httpPort) { [int]$conf.httpPort } else { 8765 }
$httpsPort = if ($conf.httpsPort) { [int]$conf.httpsPort } else { 8766 }

# ------------------------------------------------------------------ firewall
Write-Step 'Windows Firewall'
Write-Host "   The TV and the phone must be able to reach the PC (ports $httpPort and $httpsPort),"
Write-Host '   and the PC must receive the TV''s replies when it searches the network.'
if ($FilesOnly) { Write-Warn 'skipped (-FilesOnly)' }
elseif (Confirm-Choice 'Add the firewall rules? (Windows will ask for administrator permission)') {
    $nodePath = $node
    $cmd = "New-NetFirewallRule -DisplayName 'ReviveTV (app and TV)' -Direction Inbound -Protocol TCP -LocalPort $httpPort,$httpsPort -Action Allow -Profile Any | Out-Null; " +
           "New-NetFirewallRule -DisplayName 'ReviveTV (TV discovery)' -Direction Inbound -Protocol UDP -Program '$nodePath' -Action Allow -Profile Any | Out-Null"
    try { Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile', '-Command', $cmd; Write-Ok 'rules added' }
    catch { Write-Warn "rules not added: $($_.Exception.Message)" }
}

# ------------------------------------------------------------------ TV
Write-Step 'Looking for TVs on the network (they must be on and connected to the same network)'
Push-Location $app
$out = & $node server.js --find-tv
Pop-Location
if ($out -match '^FOUND (.+)') { Write-Ok "TV found: $($Matches[1]) (more TVs can be added later from the app)" }
else {
    Write-Warn 'no DLNA TV found.'
    Write-Host '   Turn it on and run Install.ps1 again, or write the address of its DLNA description'
    Write-Host '   in App\config.json (e.g. "tv": "http://192.168.1.20:52323/dmr.xml").'
}

# ------------------------------------------------------------------ HTTPS (installable phone app)
Write-Step 'HTTPS certificate (to install the app on the phone)'
$caFile = Join-Path $app 'certs\ca.crt'
# a local CA made by an older version only restricted IP addresses (its key could also sign domain names)
$caWeak = $false
if (Test-Path $caFile) {
    try {
        $ca = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList $caFile
        $nc = $ca.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.30' }
        $caWeak = -not ($nc -and [Text.Encoding]::ASCII.GetString($nc.RawData).Contains('invalid'))
    } catch { }
}
if ($caWeak) {
    Write-Warn 'the local certificate authority was made by an older version: it restricts IP addresses but not domain names.'
    Write-Host '   Replacing it is safer; afterwards every phone has to install the new certificate again (Install as an app).'
    if (Confirm-Choice 'Replace the local certificate authority now?' $false) {
        try { & (Join-Path $app 'Create-Certificate.ps1') -NewCA; Write-Ok 'new certificate authority and certificate created: reinstall it on your phones' }
        catch { Write-Warn "not replaced: $($_.Exception.Message)" }
    } else { Write-Host '   You can do it later with: App\Create-Certificate.ps1 -NewCA' }
}
elseif (Test-Path (Join-Path $app 'certs\server.crt')) { Write-Ok 'certificate already exists (run App\Create-Certificate.ps1 again if the PC''s address changes)' }
else {
    try { & (Join-Path $app 'Create-Certificate.ps1'); Write-Ok 'certificate created' }
    catch { Write-Warn "certificate not created: $($_.Exception.Message). The app still works over HTTP, but it cannot be installed as an app." }
}

# ------------------------------------------------------------------ shortcuts and automatic startup
Write-Step 'Shortcuts'
if ($FilesOnly) { Write-Warn 'skipped (-FilesOnly)' } else {
$sh = New-Object -ComObject WScript.Shell
$desk = [Environment]::GetFolderPath('Desktop')
$ico = Join-Path $app 'revivetv.ico'
$l = $sh.CreateShortcut((Join-Path $desk 'Start ReviveTV.lnk'))
$l.TargetPath = "$env:WINDIR\System32\wscript.exe"; $l.Arguments = "`"$(Join-Path $root 'Start-ReviveTV.vbs')`""; $l.WorkingDirectory = $root; $l.IconLocation = $ico; $l.Save()
$l = $sh.CreateShortcut((Join-Path $desk 'Stop ReviveTV.lnk'))
$l.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"; $l.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$(Join-Path $root 'Stop-ReviveTV.ps1')`""
$l.WorkingDirectory = $root; $l.IconLocation = $ico; $l.Save()
Write-Ok 'on the Desktop: "Start ReviveTV" and "Stop ReviveTV"'
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'ReviveTV.lnk'
if (Confirm-Choice 'Start ReviveTV automatically when the PC starts?') {
    $l = $sh.CreateShortcut($startup)
    $l.TargetPath = "$env:WINDIR\System32\wscript.exe"; $l.Arguments = "`"$(Join-Path $root 'Start-ReviveTV.vbs')`""; $l.WorkingDirectory = $root; $l.IconLocation = $ico; $l.Save()
    Write-Ok 'automatic startup enabled (remove it by deleting "ReviveTV" from the Startup folder)'
} elseif (Test-Path $startup) { Remove-Item $startup; Write-Ok 'automatic startup removed' }
}

# ------------------------------------------------------------------ done
Write-Step 'Done'
$ip = (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | ForEach-Object { $_.IPv4Address.IPAddress } | Select-Object -First 1)
if (-not $FilesOnly -and (Confirm-Choice 'Start ReviveTV now?')) { & "$env:WINDIR\System32\wscript.exe" (Join-Path $root 'Start-ReviveTV.vbs'); Start-Sleep -Seconds 3 }
Write-Host ''
Write-Host "   Open this on your phone (same Wi-Fi network):  http://${ip}:$httpPort/" -ForegroundColor White
Write-Host "   To install it as an app, tap 'Install as an app' at the top of the page and follow the instructions." -ForegroundColor White
Write-Host ''
