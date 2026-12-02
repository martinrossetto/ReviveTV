# Creates the HTTPS certificates for the ReviveTV app.
#  - Local certificate authority (CA): created only once, valid for 10 years. It can sign ONLY
#    192.168.x.x addresses (Name Constraints), so it cannot be used to impersonate
#    internet websites even if its key were stolen.
#  - Server certificate: for the PC's current IP address, valid for 397 days.
# Run this script again if the PC's IP address changes or when the certificate is about to expire,
# then restart ReviveTV (Stop and Start).
# Requires OpenSSL: it ships with Git for Windows (https://git-scm.com), or pass its path with -OpenSsl.

param([string]$Ip, [string]$OpenSsl)

$ErrorActionPreference = 'Stop'
if (-not $OpenSsl) {
    $cands = @((Get-Command openssl.exe -ErrorAction SilentlyContinue).Source)
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    if ($git) { $g = Split-Path (Split-Path $git.Source); $cands += (Join-Path $g 'mingw64\bin\openssl.exe'), (Join-Path $g 'usr\bin\openssl.exe') }
    $cands += "$env:ProgramFiles\Git\mingw64\bin\openssl.exe", "$env:ProgramFiles\Git\usr\bin\openssl.exe", "$env:ProgramFiles\OpenSSL-Win64\bin\openssl.exe"
    $OpenSsl = $cands | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}
if (-not $OpenSsl) { throw 'OpenSSL not found: install Git for Windows (https://git-scm.com) or pass its path with -OpenSsl' }
$openssl = $OpenSsl
$port = 8766
$cfg = Join-Path $PSScriptRoot 'config.json'
if (Test-Path $cfg) { try { $c = Get-Content $cfg -Raw | ConvertFrom-Json; if ($c.httpsPort) { $port = [int]$c.httpsPort } } catch { } }
$dir = Join-Path $PSScriptRoot 'certs'
New-Item -ItemType Directory -Force $dir | Out-Null

if (-not $Ip) {
    # the network adapter connected to the router (the one with the default gateway)
    $Ip = (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } |
        ForEach-Object { $_.IPv4Address.IPAddress } | Where-Object { $_ -like '192.168.*' } | Select-Object -First 1)
}
if ($Ip -notlike '192.168.*') { throw "PC IP address not found or outside the 192.168.x.x network: '$Ip'" }

$caKey = Join-Path $dir 'ca.key'; $caCrt = Join-Path $dir 'ca.crt'
if (-not (Test-Path $caCrt)) {
    $caCnf = Join-Path $dir 'ca.cnf'
    @"
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca
[dn]
CN = ReviveTV - local CA ($env:COMPUTERNAME)
O = ReviveTV
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;IP:192.168.0.0/255.255.0.0
"@ | Set-Content $caCnf -Encoding ASCII
    & $openssl ecparam -name prime256v1 -genkey -noout -out $caKey
    & $openssl req -x509 -new -key $caKey -sha256 -days 3650 -config $caCnf -out $caCrt
    if ($LASTEXITCODE) { throw 'CA creation failed' }
    Write-Host "Local certificate authority created: $caCrt"
}

$key = Join-Path $dir 'server.key'; $csr = Join-Path $dir 'server.csr'; $crt = Join-Path $dir 'server.crt'; $cnf = Join-Path $dir 'server.cnf'
@"
[req]
distinguished_name = dn
prompt = no
[dn]
CN = $Ip
[ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:$Ip
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
"@ | Set-Content $cnf -Encoding ASCII
& $openssl ecparam -name prime256v1 -genkey -noout -out $key
& $openssl req -new -key $key -config $cnf -out $csr
& $openssl x509 -req -in $csr -CA $caCrt -CAkey $caKey -CAcreateserial -days 397 -sha256 -extfile $cnf -extensions ext -out $crt
if ($LASTEXITCODE) { throw 'server certificate creation failed' }
Remove-Item $csr -ErrorAction SilentlyContinue

# The CA private key stays readable only by the current user
icacls $caKey /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null

Write-Host "HTTPS certificate created for https://${Ip}:$port (valid for 397 days)" -ForegroundColor Green
