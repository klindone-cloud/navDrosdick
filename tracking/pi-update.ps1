# Hops the laptop onto the Pi's navDrosdick Wi-Fi, pushes tonight's code to the
# Pi (deploy.ps1 -Quick, keeps calibration), checks sudo, then rejoins the
# Wi-Fi you were on. Logged to logs\pi-update.log.
#   powershell -ExecutionPolicy Bypass -File .\tracking\pi-update.ps1
$ErrorActionPreference = "Continue"
Set-Location (Resolve-Path "$PSScriptRoot\..")
New-Item -ItemType Directory -Force logs | Out-Null
Start-Transcript -Path logs\pi-update.log -Force | Out-Null

$prev = ((netsh wlan show interfaces) -match '^\s+SSID\s+:' | Select-Object -First 1) -replace '^\s+SSID\s+:\s*', ''
Write-Host "current Wi-Fi: $prev"

$wlanXml = @"
<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>navDrosdick</name>
  <SSIDConfig><SSID><name>navDrosdick</name></SSID></SSIDConfig>
  <connectionType>ESS</connectionType><connectionMode>manual</connectionMode>
  <MSM><security>
    <authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption>
    <sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>drosdick</keyMaterial></sharedKey>
  </security></MSM>
</WLANProfile>
"@
$xml = Join-Path $env:TEMP "navDrosdick-wlan.xml"
$wlanXml | Set-Content $xml -Encoding UTF8
netsh wlan add profile filename="$xml" user=current | Out-Host
netsh wlan connect name=navDrosdick | Out-Host

$up = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep 2
    if (Test-Connection 10.42.0.1 -Count 1 -Quiet -ErrorAction SilentlyContinue) { $up = $true; break }
}
Write-Host "Pi reachable at 10.42.0.1: $up"

if ($up) {
    ssh -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new pi@10.42.0.1 "hostname; (sudo -n true 2>/dev/null && echo SUDO_OK) || echo SUDO_NEEDS_PASSWORD; ls -la /etc/sudoers.d; node --version; ls /opt/navdrosdick"
    Write-Host "==> deploy -Quick" -ForegroundColor Cyan
    & .\tracking\pi\deploy.ps1 -Quick -PiHost 10.42.0.1
    Write-Host "DEPLOY EXIT: $LASTEXITCODE"
    Start-Sleep 2
    try { (Invoke-WebRequest -UseBasicParsing http://10.42.0.1/api/state -TimeoutSec 5).Content.Substring(0, 600) | Out-Host } catch { Write-Host "state: $_" }
    try { (Invoke-WebRequest -UseBasicParsing http://10.42.0.1/api/whoami -TimeoutSec 5).Content | Out-Host } catch { Write-Host "whoami: $_" }
}

if ($prev -and $prev -ne "navDrosdick") {
    Write-Host "==> back to $prev"
    netsh wlan connect name="$prev" | Out-Host
    Start-Sleep 8
}
Write-Host "==> done" -ForegroundColor Green
Stop-Transcript | Out-Null
