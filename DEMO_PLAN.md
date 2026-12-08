# Final demo plan (Thursday, Dec 10)

## What the demo shows

1. Scan a QR code → the site opens on your phone with the **first-floor map**.
2. Search or tap a room → **Directions** → a path from where you are to the room, which **updates as you
   walk** (4 BLE scanners along the route; the blue dot snaps to the hallway).
3. **Wall lights**: a separate, simple demo of the chase animation (`/lights`, one light node).
4. **Advisors** follow along on their own phones at `/live`: everyone's dot plus the active route.

## Status (Dec 7)

Done and tested on the laptop (simulator + 1 real scanner):

- Scanner firmware: one sketch for every board, auto-named from the MAC, reports over USB and WiFi, configurable over serial
- USB bridge, so scanners work plugged into a laptop or the Pi with no WiFi
- Tracking server: scanners register themselves; placement and calibration are saved; least-squares trilateration with 2+ scanners; routes are shared with `/live`
- `/maps`: search, room info, directions with hallway routing, live re-routing, turn-by-turn, arrival, optional wall-light hookup
- `/live`, `/setup` (phone calibration and placement)
- Map data works offline: Supabase when reachable, otherwise the bundled `public/data/building.json`
- Pi deploy keeps calibration across redeploys and runs the USB bridge as a service

Not done or needs hardware:

- [ ] Supabase keys (teammate): add to `.env.local` + Vercel env, then `npm run snapshot` so the offline copy matches the database
- [ ] Calibration in Drosdick (the model defaults are guesses)
- [ ] Hallway graph check in Drosdick (`/maps?debug=1`); door positions are estimated from the floor plan
- [ ] Wall lights following the live route (lights are phone-driven over BLE today; see "after Thursday")

## Tonight (laptop + boards here)

1. **Make a tag.** Plug in a second board, stop the bridge, run `.\tracking\esp32\flash.ps1 -Sketch tag`, then
   power it from a power bank or phone charger. (Phones can't reliably advertise a custom BLE name; an ESP32
   tag is the dependable option.)
2. Run `npm run build`, `npm run tracker` and `npm run bridge`, then put your phone on the same network. Use Windows Mobile Hotspot if the
   campus WiFi blocks it, and open `http://<laptop-ip>:8080/setup`.
3. Walk toward and away from N-64A8 and watch the distance. Run **Calibrate 1 m**, then **Calibrate distance** at 3–5 m.
4. Plug in more boards as scanners (`flash.ps1` with no arguments, one at a time). They show up in `/setup`.
   To test triangulation in a small room, place them on the map **at their real spacing** (spacing in m × 13 = map px):
   e.g. tap 4 points about 50 px apart for scanners 4 m apart in the room. Then watch `/live`.

## In Drosdick with the Pi (Tue/Wed)

1. At home first: `.\tracking\pi\deploy.ps1` (Pi on your home WiFi).
2. Pick the demo route. Suggested: **front entrance → Multispace Lab 105** (~50 m, and it's light-room 1).
   Mount 4 scanners ~12–15 m apart, about chest height, not behind metal:
   entrance vestibule → atrium south → elevator corner (east/west hall junction) → outside 105.
   Each needs USB power (wall chargers or power banks). Scanners default to the Pi's network, so nothing needs reflashing.
3. Power the Pi. With no known WiFi nearby it starts `navDrosdick` by itself after about 1 min (or run `sudo nav-ap-on`).
4. Phone → join `navDrosdick` / `drosdick` → `http://10.42.0.1/setup`:
   place the 4 scanners, run **Calibrate 1 m** and **Calibrate distance**, and measure **map scale** on a taped hallway length.
5. Walk the route with the tag while watching `/maps` directions to 105 and `/live`. If the route cuts through walls,
   fix `public/data/routes-floor1.json` (click the map with `?debug=1` to read coordinates) and redeploy.
6. Print the QR code for the published app.
7. Save the calibration: `scp pi@10.42.0.1:/opt/navdrosdick/nodes.json tracking/server/` and commit.

## Demo-day runbook

- Arrive early, power the scanners and the Pi, then check `/live` shows 4/4 scanners online.
- Advisors: scan the app QR → `/live`.
- Presenter: carry the tag, open `/maps` on your phone, search "105" → **Directions** → walk.
- Lights: run `/lights` from Chrome on an Android phone or the laptop on an **https** URL (the Vercel site or
  `npm run dev`). Web Bluetooth doesn't work on the Pi's plain-http address or on iPhones.
- Fallback if tracking misbehaves: directions still work from the "Front entrance" start point, and
  `npm run sim` on a laptop shows a walking dot on `/live`.

## Decisions to make

- **How advisors connect.** Recommended: join the Pi's WiFi; it works with no internet and is already built.
  The alternative is the Vercel URL with the Pi online (Ethernet or USB phone tether) plus a tunnel, building with
  `VITE_TRACKER_URL=https://<tunnel>`. Advisors would stay on cell data, but there are more moving parts.
- **Vercel deploy.** The current production site is from before Supabase was added and has no Supabase env vars.
  The new code falls back to bundled data, so it's safe to redeploy once the keys are added.

## After Thursday

- The Pi drives the light node over BLE, so the lights follow the *live* route instead of a fixed path per room.
- Per-scanner RSSI offsets and a Kalman filter for smoother tracking; routing graphs for the other floors.
- Run over the campus network instead of the Pi's own WiFi.
