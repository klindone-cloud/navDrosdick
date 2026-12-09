# Final demo plan (Thursday, Dec 10)

## What the demo shows

1. Scan a QR code → the site opens on your phone with the **first-floor map**.
2. Search or tap a room → **Directions** → a path from where you are to the room, which **updates as you
   walk** (3 BLE scanners along the route; the blue dot stays on the hallways).
3. **Wall lights**: a separate, simple demo of the chase animation (`/lights`, one light node).
4. **Advisors** follow along on their own phones at `/live`: everyone's dot plus the active route.

## Status (Dec 8)

Done and tested on the desk with the real Pi and boards:

- **Hardware:** 4 working ESP32-C3 boards. N2, N3 and N4 are the scanners (`mode scan`) and N1 is the tag
  (`NAVTAG-1`). The board that seemed broken (MAC …57:F8) was stuck crashing on startup; reflashing
  fixed it and it's now N3.
- **WiFi fix:** these boards see the Pi's network but can't join at full WiFi power. The firmware now
  uses 15 dBm, and all 3 scanners report to the Pi over its `navDrosdick` WiFi.
- **Pi:** runs today's code (`deploy.ps1 -Quick`, no password needed). The 3 scanners are pre-placed at the
  planned spots and the model is reset to defaults, ready for calibration in Drosdick.
- **Tracking:** new hallway filter (see `tracking/README.md`). On the desk rig over the real Pi: about
  1.2–1.5 m average error after the rig's own delay, with no big jumps. The old method averaged 10–11 m.
- **Pages:** `/maps` directions to 105 follow the live dot (re-route, turn-by-turn, "You've arrived"),
  and the dot glides instead of hopping. `/live` shows the scanners online and every tag.

Not done or needs you:

- [ ] A quick look on your iPhone: join `navDrosdick` / `drosdick`, open `http://10.42.0.1/maps`
- [ ] Unplug the Pi's power for 5 s and plug it back in; check `/live` comes back with 3/3 scanners
- [ ] Calibration in Drosdick (the defaults are guesses)
- [ ] Hallway graph check in Drosdick (`/maps?debug=1`); door positions are estimated from the floor plan
- [ ] Supabase keys (teammate), then `npm run snapshot`, so the offline copy matches the database
- [ ] Optional: the Pi password, so `sudo` works (only needed for a full `deploy.ps1`)

## Dry run / setup: open `/demo` on your phone

`http://10.42.0.1/demo` walks through everything on one page and ticks each step off by itself:
the map shows where the Pi and the 3 numbered scanners go, each scanner shows online/offline and how well
it hears the tag, there's a 2-button calibration, and **Start the demo** opens `/maps` with directions
to the east restrooms (182 or 181) already running from your live position (the next turn shows on the map, no scrolling).

1. Scanners: (1) entrance hall at the atrium's bottom-left corner, (2) main hall by the atrium, on the Pi,
   (3) east corridor by restrooms 181/182. On `/demo`, hold the tag against each and tap "Tag's here" to
   tell the map which board is where.
2. Plug the Pi in under scanner 2. If it's somewhere it knows the WiFi (the network it was set up on),
   it joins that instead of making its own, and the scanners can't reach it.
3. Phone: join `navDrosdick` / `drosdick`, open `10.42.0.1/demo`, and follow the steps.

## In Drosdick with the Pi (Tue/Wed)

1. At home first: `.\tracking\pi\deploy.ps1` (Pi on your home WiFi).
2. Demo route: **front entrance → Multispace Lab 105** (66 m). Mount the 3 scanners about chest height,
   not behind metal, at these spots (already placed on the map):
   **N2 right at the front entrance**, **N3 in the main hall just east of the atrium** (about halfway),
   **N4 in the hall right outside 105**. The two end scanners must sit at the ends of the route, not a
   few metres in. Each needs USB power (wall chargers or power banks). They join the Pi's WiFi by
   themselves. Put the Pi near N3 so all three reach its WiFi easily.
3. Power the Pi. With no known WiFi nearby it starts `navDrosdick` by itself after about 1 min (or run `sudo nav-ap-on`).
4. Phone → join `navDrosdick` / `drosdick` → `http://10.42.0.1/setup`:
   check the 3 scanner spots, run **Calibrate 1 m** and **Calibrate distance**, and measure **map scale** on a taped hallway length.
5. Walk the route with the tag while watching `/maps` directions to 105 and `/live`. If the route cuts through walls,
   fix `public/data/routes-floor1.json` (click the map with `?debug=1` to read coordinates) and redeploy.
6. Print the QR code for the published app.
7. Save the calibration: `scp pi@10.42.0.1:/opt/navdrosdick/nodes.json tracking/server/` and commit.

## Demo-day runbook

- Arrive early, power the scanners and the Pi, then check `/live` shows 3/3 scanners online.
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
