# Builds the website and installs it + the tracking server on the Pi.
# Run from the repo root:   .\tracking\pi\deploy.ps1
# Options:                  .\tracking\pi\deploy.ps1 -PiHost 10.42.0.1 -User pi
param(
    [string]$PiHost = "navdrosdick.local",
    [string]$User = "pi"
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
Copy-Item "tracking\pi\setup-pi.sh" $stage
Copy-Item "dist" "$stage\dist" -Recurse
# Windows line endings break bash scripts
(Get-Content "$stage\setup-pi.sh" -Raw).Replace("`r`n", "`n") | Set-Content "$stage\setup-pi.sh" -NoNewline

$target = "$User@$PiHost"
Write-Host "==> Copying to $target (enter the Pi password if asked)" -ForegroundColor Cyan
ssh $target "rm -rf ~/navdrosdick && mkdir -p ~/navdrosdick"
scp -r "$stage\*" "${target}:~/navdrosdick/"
if ($LASTEXITCODE -ne 0) { throw "copy failed" }

Write-Host "==> Running setup on the Pi" -ForegroundColor Cyan
ssh -t $target "sudo bash ~/navdrosdick/setup-pi.sh"
