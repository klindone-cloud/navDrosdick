# Builds the website and installs it + the tracking server on the Pi.
# Run from the repo root:   .\tracking\pi\deploy.ps1
# Options:                  .\tracking\pi\deploy.ps1 -PiHost 10.42.0.1 -User pi
# Code/site update only (no Pi password, keeps calibration):  .\tracking\pi\deploy.ps1 -Quick
param(
    [string]$PiHost = "navdrosdick.local",
    [string]$User = "pi",
    [switch]$Quick
)
$ErrorActionPreference = "Stop"

# 32-bit PowerShell can't see System32\OpenSSH, so find ssh/scp explicitly
$sshDir = @("$env:WINDIR\System32\OpenSSH", "$env:WINDIR\Sysnative\OpenSSH") |
    Where-Object { Test-Path "$_\ssh.exe" } | Select-Object -First 1
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
    if (-not $sshDir) { throw "OpenSSH client not found (Settings > Apps > Optional features > OpenSSH Client)" }
    $env:PATH = "$sshDir;$env:PATH"
}
$root = Resolve-Path "$PSScriptRoot\..\.."
Set-Location $root

Write-Host "==> Building website" -ForegroundColor Cyan
npm run build
if ($LASTEXITCODE -ne 0) { throw "build failed" }

$stage = Join-Path $env:TEMP "navdrosdick-deploy"
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory "$stage\server", "$stage\bridge" | Out-Null
Copy-Item "tracking\server\*.mjs", "tracking\server\nodes.json" "$stage\server"
Copy-Item "tracking\bridge\serial_bridge.py" "$stage\bridge"
Copy-Item "tracking\pi\setup-pi.sh", "tracking\pi\captive.sh" $stage
Copy-Item "dist" "$stage\dist" -Recurse
# Windows line endings break bash scripts
foreach ($f in "setup-pi.sh", "captive.sh") {
    (Get-Content "$stage\$f" -Raw).Replace("`r`n", "`n") | Set-Content "$stage\$f" -NoNewline
}

$target = "$User@$PiHost"

if ($Quick) {
    # Code + website only, no password: the app folder belongs to the pi user and
    # systemd restarts the server by itself (Restart=always). Keeps nodes.json.
    Write-Host "==> Quick update of /opt/navdrosdick on $target" -ForegroundColor Cyan
    ssh $target "rm -rf /tmp/navdeploy && mkdir -p /tmp/navdeploy"
    scp -r "$stage\server" "$stage\bridge" "$stage\dist" "${target}:/tmp/navdeploy/"
    if ($LASTEXITCODE -ne 0) { throw "copy failed" }
    $remote = @'
set -e
APP=/opt/navdrosdick
cp /tmp/navdeploy/server/*.mjs /tmp/navdeploy/bridge/serial_bridge.py "$APP"/
rm -rf "$APP/dist.new" && cp -r /tmp/navdeploy/dist "$APP/dist.new" && rm -rf "$APP/dist" && mv "$APP/dist.new" "$APP/dist"
pkill -f server[.]mjs || true
for i in $(seq 1 20); do sleep 0.5; curl -fs -m 2 localhost/api/info >/dev/null && { echo "server restarted"; exit 0; }; done
echo "WARNING: server did not come back; check: journalctl -u navdrosdick -n 50"; exit 1
'@
    ssh $target ($remote -replace "`r", "")
    if ($LASTEXITCODE -ne 0) { throw "restart failed" }
    Write-Host "Done." -ForegroundColor Green
    return
}

Write-Host "==> Copying to $target (enter the Pi password if asked)" -ForegroundColor Cyan
ssh $target "rm -rf ~/navdrosdick && mkdir -p ~/navdrosdick"
scp -r "$stage\*" "${target}:~/navdrosdick/"
if ($LASTEXITCODE -ne 0) { throw "copy failed" }

Write-Host "==> Running setup on the Pi" -ForegroundColor Cyan
ssh -t $target "sudo bash ~/navdrosdick/setup-pi.sh"
