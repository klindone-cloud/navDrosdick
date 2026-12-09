# One-shot hardware bring-up: compile both sketches, flash every plugged-in
# ESP32 as a scanner, name them Z1..Z4, switch them to Wi-Fi (phone) mode, and
# check the Pi. Everything is logged to logs\tonight.log.
#   powershell -ExecutionPolicy Bypass -File .\tracking\tonight.ps1
#   ... -NoFlash        skip compile/flash, just configure + check
param([switch]$NoFlash)
$ErrorActionPreference = "Continue"
Set-Location (Resolve-Path "$PSScriptRoot\..")
New-Item -ItemType Directory -Force logs | Out-Null
Start-Transcript -Path logs\tonight.log -Force | Out-Null

$cli = (Get-Command arduino-cli -ErrorAction SilentlyContinue).Source
if (-not $cli) { $cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe" }
$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $py) { $py = (Get-Command py -ErrorAction SilentlyContinue).Source }
Write-Host "arduino-cli: $cli"; Write-Host "python: $py"
& $cli version
& $cli core list
& $py -c "import serial; print('pyserial', serial.__version__)"

function Get-Boards {
    (& $cli board list --format json | ConvertFrom-Json).detected_ports |
        Where-Object { $_.port.properties.vid -in @("0x303A", "0x10C4", "0x1A86") } |
        ForEach-Object { $_.port.address } | Sort-Object
}
$ports = @(Get-Boards)
Write-Host "==> boards found: $($ports -join ', ') ($($ports.Count))" -ForegroundColor Cyan

$scanFqbn = "esp32:esp32:esp32c3:CDCOnBoot=cdc,PartitionScheme=huge_app"
$lightFqbn = "esp32:esp32:esp32c3:CDCOnBoot=cdc"
$scanOut = Join-Path $env:TEMP "nav-scanner-build"
$lightOut = Join-Path $env:TEMP "nav-lights-build"

if (-not $NoFlash) {
    Write-Host "==> NeoPixel library (for the light strip)" -ForegroundColor Cyan
    & $cli lib install "Adafruit NeoPixel"
    Write-Host "==> compile scanner" -ForegroundColor Cyan
    & $cli compile --fqbn $scanFqbn --output-dir $scanOut tracking\esp32\scanner
    $scanOk = $LASTEXITCODE -eq 0
    Write-Host "SCANNER COMPILE: $(if ($scanOk) {'OK'} else {'FAILED'})"
    Write-Host "==> compile lights" -ForegroundColor Cyan
    & $cli compile --fqbn $lightFqbn --output-dir $lightOut tracking\esp32\lights
    Write-Host "LIGHTS COMPILE: $(if ($LASTEXITCODE -eq 0) {'OK'} else {'FAILED'})"
    if (-not $scanOk) { Write-Host "stopping: scanner didn't compile"; Stop-Transcript; exit 1 }

    foreach ($p in $ports) {
        Write-Host "==> flash scanner -> $p" -ForegroundColor Cyan
        & $cli upload -p $p --fqbn $scanFqbn --input-dir $scanOut tracking\esp32\scanner
        if ($LASTEXITCODE -ne 0) { Start-Sleep 2; & $cli upload -p $p --fqbn $scanFqbn --input-dir $scanOut tracking\esp32\scanner }
        Write-Host "FLASH $p : $(if ($LASTEXITCODE -eq 0) {'OK'} else {'FAILED'})"
    }
    Start-Sleep 4
    $ports = @(Get-Boards)
}

Write-Host "==> name boards Z1..Z$($ports.Count), switch to Wi-Fi (phone) mode" -ForegroundColor Cyan
$i = 1
foreach ($p in $ports) {
    & $py tracking\esp32\serial_cmd.py --port $p "id Z$i" "mode wifi" "info" --listen 4
    $i++
}

Write-Host "==> Raspberry Pi" -ForegroundColor Cyan
foreach ($h in "navdrosdick.local", "10.42.0.1") {
    $ok = Test-Connection $h -Count 1 -Quiet -ErrorAction SilentlyContinue
    Write-Host "ping $h : $ok"
    if ($ok) {
        ssh -o BatchMode=yes -o ConnectTimeout=6 "pi@$h" "hostname; whoami; (sudo -n true 2>/dev/null && echo SUDO_OK) || echo SUDO_NEEDS_PASSWORD; ls /etc/sudoers.d 2>/dev/null; nmcli -t -f NAME,DEVICE con show --active"
        break
    }
}
Write-Host "==> done. Log: logs\tonight.log" -ForegroundColor Green
Stop-Transcript | Out-Null
