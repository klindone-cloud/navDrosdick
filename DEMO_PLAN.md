# Final demo plan (Thursday, Dec 10): entrance → first-floor restroom on an iPhone

## What changed on Dec 8 (and why)

The BLE tag barely reached the scanners (weak C3 antennas, body blocking), so tracking failed in the hallway.
Now the **iPhone itself is tracked over Wi-Fi**:

- The phone joins the Pi's `navDrosdick` Wi-Fi and opens the site. The page pings the Pi 4x a second.
- Scanners run **`mode wifi`**: no Bluetooth; the C3 sniffs Wi-Fi frames on the Pi's channel while staying
  connected (ESP-IDF sniffer mode) and reports each MAC's RSSI 3x a second. A phone transmits far stronger than
  the C3 tag, and all 4 boards become scanners (no 5th board needed for tracking).
- The Pi maps the phone's IP → MAC (ARP table) in `/api/whoami`, so the phone becomes tag `PHONE-xxxx`.
- **Zone mode** (`tracking/server/zones.mjs`), exactly Goal 1: 4 scanners = 4 zones; the loudest scanner wins
  (1.2 s window, 4 dB hysteresis, 0.4 s dwell, skipping a zone takes 3x longer). The dot walks along the hallway
  to the new zone's spot. Simulation (`node tracking/rig/zones-eval.mjs`): ~90–95% standing accuracy,
  ~90–97% of crossings under 2 s, with a deliberately pessimistic radio model. Real numbers come from the trials.
- The BLE tag still works as a backup (`mode scan` on the scanners, tag NAVTAG-1); zone mode handles both.
- **Goal 3**: new `tracking/esp32/lights/lights.ino`. The light controller joins the Pi's Wi-Fi, checks in, and the
  Pi sends it `route 1` / `zone k` / `arrived` / `clear` over HTTP, timing each round trip. The lights follow the
  walker automatically while someone navigates to restroom 181/182. The app shows an **on-screen light strip**
  running the same pattern, so the path animation shows even without the physical strip.
- **Goal 2**: captive portal (`tracking/pi/captive.sh`, needs sudo) + printable QR card at `/qr`.
- **`/test`**: the trial logger for all three goals (standing, crossings with keys 1–4, 20 light commands,
  onboarding times), pass/fail computed, saved on the Pi, **Download CSV**.

## Layout (map spots in `src/data/demoZones.js`)

| Zone | Where to mount the scanner (chest height, clear line of sight) |
|---|---|
| 1 Entrance | inside the front doors, just past the vestibule |
| 2 West hall | main hall at the Holy Grounds (west) end of the atrium |
| 3 Main hall | main hall between the atrium and the elevators |
| 4 Restrooms | east hallway by elevators 1/2, just before restroom 182 |

Pi: in the main hall near the Zone 2/3 boundary (middle of the route, ~25 m to each end).
Tape zone boundaries halfway between neighbouring scanners. Route: front entrance → Women's Restroom 182 (~60 m).
(Want the men's room? `/go?to=181`.)

## Wednesday checklist (in order)

1. **Compile check (no board needed):** `.\tracking\esp32\flash.ps1 -CompileOnly` and
   `.\tracking\esp32\flash.ps1 -Sketch lights -CompileOnly`. For the strip: Arduino IDE → Library Manager →
   "Adafruit NeoPixel" (without it, lights still build and run, serial log + onboard LED only).
2. **Flash all 4 boards as scanners** (`flash.ps1`), then put them in Wi-Fi mode, one at a time over USB:
   `python tracking/bridge/serial_bridge.py --cmd "mode wifi"` (board reboots). Optional: `id Z1` … `id Z4`.
3. **Light controller:** flash the 5th board / the midterm light ESP32 with `flash.ps1 -Sketch lights`.
   Strip wiring if not GPIO 4 / 60 LEDs: serial `pin 5`, `leds 30`. No 5th board? Buy a classic ESP32 DevKit
   (Micro Center) — Goal 3 needs a real board to answer; the on-screen strip covers the visuals either way.
4. **Pi sudo check:** `ssh pi@navdrosdick.local "sudo -n true && echo SUDO_OK"`.
   - SUDO_OK → `.\tracking\pi\deploy.ps1` (full install, turns the captive portal on).
   - asks for a password → `.\tracking\pi\deploy.ps1 -Quick` (everything except the captive portal).
     Goal 2 then runs as "QR joins Wi-Fi + backup URL 10.42.0.1/go", reported as partly met.
5. **10-minute range check** (desk or hallway): one scanner in `mode wifi`, iPhone on `navDrosdick`, open
   `http://10.42.0.1/test`. Watch "Hears PHONE-xxxx" while walking away: expect readings out to 20 m+.
6. **In Drosdick:** mount the 4 scanners + Pi, open `/test` on the laptop, assign each board to its zone
   (hold the phone next to a board: the loudest one is it). Set any leftover board to "not used".
7. **Walk it** on the iPhone: `http://10.42.0.1/go` → directions to 182, the dot steps zone to zone, lights follow.
8. **Run the trials** from `/test` (80 standing, 30 crossings, 20 light commands, 10 QR scans with screen
   recording), then **Download CSV**. Record a backup video of each goal.
9. Print the QR card: open `http://10.42.0.1/qr` on the laptop → Ctrl+P.

## Demo day

- Power Pi + scanners + light controller; `/test` shows 4/4 scanners online.
- Advisors: scan the QR → directions open (captive) or tap the backup link; `/live` on the booth laptop.
- Presenter: `/go` on the iPhone, walk entrance → restroom. Booth laptop shows `/live` (dot + route) or `/test`.
- Tuning live if needed (no redeploy): `POST /api/model {"zoneHystDb":5}` etc.; `{"tracking":"hallway"}` switches
  back to the old filter.
- Fallbacks: BLE tag (`mode scan` + tag board), or directions from the entrance with no live dot.

## Honest limits to present (testing data / engineering judgment)

- iPhone Safari can't scan or advertise Bluetooth, so the phone is tracked by its Wi-Fi packets instead.
- iOS only opens the captive sheet after a Camera-QR join once Settings > Wi-Fi is opened (Apple developer forums),
  and iOS 26 has a known captive-sheet bug. Goal 2 is measured as-is; report failures with this explanation.
- Zone tracking resolves which ~15 m stretch you're in, not your exact spot. The goal asks for zones, and that's
  the reliable choice with RSSI indoors.
- Privacy: only phones that open the site are tracked (by MAC on a private network), nothing is stored.
