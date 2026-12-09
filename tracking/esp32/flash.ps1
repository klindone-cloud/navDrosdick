# Flash a navDrosdick board from the command line (uses the arduino-cli bundled
# with Arduino IDE 2 and the "esp32" board package).
#
#   .\tracking\esp32\flash.ps1                    # scanner firmware, first ESP32 found
#   .\tracking\esp32\flash.ps1 -Sketch tag        # make this board a NAVTAG
#   .\tracking\esp32\flash.ps1 -Sketch lights     # Wi-Fi light controller (Goal 3)
#   .\tracking\esp32\flash.ps1 -CompileOnly       # just check it builds, no board needed
#   .\tracking\esp32\flash.ps1 -Port COM5 -Board esp32:esp32:esp32   # classic ESP32
param(
    [ValidateSet("scanner", "tag", "lights")] [string]$Sketch = "scanner",
    [switch]$CompileOnly,
    [string]$Port = "",
    [string]$Board = "esp32:esp32:esp32c3:CDCOnBoot=cdc"
)
$ErrorActionPreference = "Stop"
$cli = (Get-Command arduino-cli -ErrorAction SilentlyContinue).Source
if (-not $cli) { $cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe" }
if (-not (Test-Path $cli)) { throw "arduino-cli not found; install Arduino IDE 2" }

if (-not $Port -and -not $CompileOnly) {
    $Port = (& $cli board list --format json | ConvertFrom-Json).detected_ports |
        Where-Object { $_.port.properties.vid -in @("0x303A", "0x10C4", "0x1A86") } |
        Select-Object -First 1 -ExpandProperty port | Select-Object -ExpandProperty address
    if (-not $Port) { throw "no ESP32 found; plug one in or pass -Port COMx" }
}
# BLE + WiFi need the bigger app partition
$fqbn = if ($Sketch -eq "scanner" -and $Board -notmatch "PartitionScheme") {
    if ($Board -match ":.*:.*:") { "$Board,PartitionScheme=huge_app" } else { "$Board`:PartitionScheme=huge_app" }
} else { $Board }

$dir = Join-Path $PSScriptRoot $Sketch
$out = Join-Path $env:TEMP "navdrosdick-$Sketch-build"
Write-Host "==> $Sketch -> $Port ($fqbn)" -ForegroundColor Cyan
& $cli compile --fqbn $fqbn --output-dir $out $dir
if ($LASTEXITCODE -ne 0) { throw "compile failed" }
if ($CompileOnly) { Write-Host "compiled OK" -ForegroundColor Green; return }
& $cli upload -p $Port --fqbn $fqbn --input-dir $out $dir
if ($LASTEXITCODE -ne 0) {
    # a blank/boot-looping board often misses the first attempt
    Write-Host "upload failed, retrying..." -ForegroundColor Yellow
    Start-Sleep 2
    & $cli upload -p $Port --fqbn $fqbn --input-dir $out $dir
}
if ($LASTEXITCODE -ne 0) {
    # blank boards on native USB sometimes only answer to a USB-level reset
    $esptool = Get-ChildItem "$env:LOCALAPPDATA\Arduino15\packages\esp32\tools\esptool_py" -Recurse -Filter esptool.exe |
        Select-Object -First 1 -ExpandProperty FullName
    $merged = Get-ChildItem $out -Filter "*.merged.bin" | Select-Object -First 1 -ExpandProperty FullName
    if ($esptool -and $merged) {
        Write-Host "trying esptool with usb-reset..." -ForegroundColor Yellow
        & $esptool --port $Port --before usb-reset write-flash 0x0 $merged
    }
}
if ($LASTEXITCODE -ne 0) { throw "upload failed (is the bridge holding the port? stop it first)" }
Write-Host "Done. Stop/start the USB bridge to pick the board back up." -ForegroundColor Green
