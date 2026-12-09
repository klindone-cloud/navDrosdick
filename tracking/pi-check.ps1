# Joins navDrosdick, collects the Pi's state into logs\pi-check.txt, rejoins your Wi-Fi.
$ErrorActionPreference = "Continue"
Set-Location (Resolve-Path "$PSScriptRoot\..")
New-Item -ItemType Directory -Force logs | Out-Null
$out = "logs\pi-check.txt"
$prev = ((netsh wlan show interfaces) -match '^\s+SSID\s+:' | Select-Object -First 1) -replace '^\s+SSID\s+:\s*', ''
"prev wifi: $prev" | Set-Content $out
netsh wlan connect name=navDrosdick | Out-Null
$up = $false
for ($i = 0; $i -lt 20; $i++) { Start-Sleep 2; if (Test-Connection 10.42.0.1 -Count 1 -Quiet -ErrorAction SilentlyContinue) { $up = $true; break } }
"pi up: $up" | Add-Content $out
if ($up) {
    $cmd = 'echo "== who"; hostname; whoami; id; echo "== sudo"; (sudo -n true 2>&1 && echo SUDO_OK) || echo SUDO_NEEDS_PASSWORD; ls -la /etc/sudoers.d 2>&1; echo "== app"; ls -la /opt/navdrosdick; grep -c zoneTracker /opt/navdrosdick/server.mjs; echo "== procs"; ps -eo user,pid,lstart,args | grep -v grep | grep -i node; echo "== unit"; systemctl cat navdrosdick 2>&1 | head -20; systemctl status navdrosdick --no-pager 2>&1 | head -12; echo "== whoami api"; curl -s -m 3 localhost/api/whoami; echo; curl -s -m 3 localhost:8080/api/whoami; echo'
    ssh -o BatchMode=yes -o ConnectTimeout=6 pi@10.42.0.1 $cmd *>> $out
}
if ($prev -and $prev -ne "navDrosdick") { netsh wlan connect name="$prev" | Out-Null; Start-Sleep 8 }
"done" | Add-Content $out
