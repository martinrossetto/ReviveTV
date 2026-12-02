# Starts ReviveTV: the Node.js server that serves the phone app and sends videos to the TV.
# If it is already running it is not started twice. Used by the "Start ReviveTV" shortcut and
# by Windows automatic startup (if chosen in Install.ps1).

param([int]$NetworkWaitSec = 90)

$root = $PSScriptRoot
$app  = Join-Path $root 'App\server.js'
$log  = Join-Path $root 'startup.log'
function Write-Log($msg) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg" | Add-Content -Path $log -Encoding UTF8 }

# configuration (App\config.json): port and, if given, the path of node.exe
$conf = [pscustomobject]@{}
$cfgFile = Join-Path $root 'App\config.json'
if (Test-Path $cfgFile) { try { $conf = Get-Content $cfgFile -Raw | ConvertFrom-Json } catch { Write-Log "invalid config.json: $($_.Exception.Message)" } }
$port = if ($conf.httpPort) { [int]$conf.httpPort } else { 8765 }

$node = $null
if ($conf.node -and $conf.node -ne 'auto') { $node = $conf.node }
elseif (Test-Path (Join-Path $root 'tools\node\node.exe')) { $node = Join-Path $root 'tools\node\node.exe' }
else { $cmd = Get-Command node.exe -ErrorAction SilentlyContinue; if ($cmd) { $node = $cmd.Source } }
if (-not $node -or -not (Test-Path $node)) { Write-Log 'ERROR: Node.js not found (run Install.ps1)'; exit 1 }

# At boot the network may come up a few seconds later: wait until the adapter connected
# to the router has an address, so the TV and the phone can find the PC.
$t0 = Get-Date
while (((Get-Date) - $t0).TotalSeconds -lt $NetworkWaitSec) {
    $up = Get-NetIPConfiguration -ErrorAction SilentlyContinue | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' }
    if ($up) { break }
    Start-Sleep -Seconds 2
}
$ip = ($up | ForEach-Object { $_.IPv4Address.IPAddress } | Select-Object -First 1)
Write-Log "starting (network: $(if ($ip) { $ip } else { 'not found' }))"

if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Write-Log 'ReviveTV already running'; exit 0 }
Start-Process $node -ArgumentList "`"$app`"" -WorkingDirectory (Split-Path $app) -WindowStyle Hidden
Write-Log "ReviveTV started: http://${ip}:$port/"

# the HTTPS certificate is issued for the PC's address: if the address changes it must be recreated
$cnf = Join-Path $root 'App\certs\server.cnf'
if ($ip -and (Test-Path $cnf) -and -not (Select-String -Path $cnf -Pattern ([regex]::Escape("IP:$ip")) -Quiet)) {
    Write-Log "WARNING: the PC's address has changed ($ip): run App\Create-Certificate.ps1 again for the installable app (HTTPS)"
}
