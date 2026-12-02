# Creates the HTTPS certificates for the ReviveTV app.
#  - Local certificate authority (CA): created only once, valid for 10 years. Its Name Constraints
#    allow ONLY 192.168.x.x addresses: no domain names (the only one allowed is the reserved,
#    non-existent "invalid") and no other IP addresses. So even if its key were stolen, it could
#    not be used to impersonate an internet website. It can also only sign server certificates.
#  - Server certificate: for the PC's current IP address, valid for 397 days.
# Run this script again if the PC's IP address changes or when the certificate is about to expire,
# then restart ReviveTV (Stop and Start).
# -NewCA replaces the local CA (e.g. one made by an older version, which did not restrict domain
# names): the phones then have to install the new certificate again.
# Requires OpenSSL: it ships with Git for Windows (https://git-scm.com), or pass its path with -OpenSsl.

param([string]$Ip, [string]$OpenSsl, [switch]$NewCA)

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
# a CA made by an older version only restricted IP addresses: it could still sign domain names
if (Test-Path $caCrt) {
    $weak = -not ((& $openssl x509 -in $caCrt -noout -text) -match 'DNS:invalid')
    if ($weak -and $NewCA) {
        $old = Join-Path $dir ('old-ca-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        New-Item -ItemType Directory -Force $old | Out-Null
        Get-ChildItem $dir -File -Filter 'ca.*' | Move-Item -Destination $old
        Write-Host "Old local CA moved to $old"
    } elseif ($weak) {
        Write-Warning ("The local CA was made by an older version of ReviveTV: it only restricts IP addresses, so its key " +
            "could also sign certificates for internet domain names. Run this script again with -NewCA to replace it, " +
            "then install the new certificate on your phones and remove the old one.")
    } elseif ($NewCA) {
        Write-Host 'The local CA already restricts domain names: kept (delete App\certs\ca.* to create a new one anyway).'
    }
}
if (-not (Test-Path $caCrt)) {
    $caCnf = Join-Path $dir 'ca.cnf'
    @"
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca
[dn]
CN = ReviveTV - local CA ($env:COMPUTERNAME, $(Get-Date -Format 'yyyy-MM'))
O = ReviveTV
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;IP:192.168.0.0/255.255.0.0, permitted;DNS:invalid
"@ | Set-Content $caCnf -Encoding ASCII
    & $openssl ecparam -name prime256v1 -genkey -noout -out $caKey
    & $openssl req -x509 -new -key $caKey -sha256 -days 3650 -config $caCnf -out $caCrt
    if ($LASTEXITCODE) { throw 'CA creation failed' }
    Write-Host "Local certificate authority created: $caCrt"
    Write-Host 'Install it on every phone from the app (Install as an app) and remove any older ReviveTV certificate.' -ForegroundColor Yellow
}

$key = Join-Path $dir 'server.key'; $csr = Join-Path $dir 'server.csr'; $crt = Join-Path $dir 'server.crt'; $cnf = Join-Path $dir 'server.cnf'
@"
[req]
distinguished_name = dn
prompt = no
[dn]
# not the IP address: with the CA's DNS constraint some checkers read a dotted CN as a domain name
CN = ReviveTV server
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
