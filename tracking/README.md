# Live tracking

```
 NAVTAG (ESP32 tag or phone)          ESP32 scanners (same firmware on every board)
      BLE advert  ───────────────►   hear RSSI once a second
                                        │  USB serial ─► serial_bridge.py ─┐
                                        │  WiFi POST ──────────────────────┤
                                                                           ▼
 phones / laptops  ◄── SSE /api/stream ──  tracking server (Pi or laptop, server.mjs)
   /maps  directions + live path              hallway filter, stores layout + calibration
   /live  advisors' view                       in nodes.json, serves the built site
   /setup place + calibrate scanners
```

## Pages

| Page | Who | What |
|---|---|---|
| `/maps` | everyone | search or tap a room, **Directions** draws the route from your live position (or the front entrance when there's no live position) and re-routes as you move. It shows "You've arrived" within 3 m. **Connect wall lights** appears on Chrome/Android over https. |
| `/live` | advisors | every tag, scanner and active route. Tap a tag to see each scanner's distance ring. |
| `/setup` | you | how-close-am-I readout, 1 m + far-distance calibration, place/rename/remove scanners by tapping the map, measure map scale |
| `/maps?debug=1` | dev | draws the hallway graph (`public/data/routes-floor1.json`) |

## Run it on a laptop (no Pi)

```powershell
npm run build                 # the tracker serves dist/
npm run tracker               # tracking server on :8080
npm run bridge                # forwards scanners plugged in over USB (any number)
```

Phone on the **same network** as the laptop: open `http://<laptop-ip>:8080/setup` (the tracker prints its
addresses). Campus WiFi usually blocks phone-to-laptop traffic. If it does, turn on
**Windows Mobile Hotspot** and join it from the phone (laptop is then `192.168.137.1`). Allow Node through
the Windows firewall when it asks.

Hot-reload dev instead: `npm run dev` (https on :5173, proxies `/api` to the tracker).

No hardware? `npm run sim` adds 4 fake scanners and a walking tag; `npm run sim -- --cleanup` removes them.

## Pages

- `/demo`: phone checklist for setting up the demo (placement, scanners online, tag, calibration, start).
- `/maps`: directions; `/live`: every tag and scanner; `/setup`: place scanners, calibrate, map scale.

## How positions are worked out

`tracking/server/positioning.mjs` keeps a probability for every point along the hallways
(`public/data/routes-floor1.json`, every 0.5 m). Each update it moves that probability at walking
speed, with some momentum in the direction you've been walking, and weighs every point by how well
it explains what each scanner hears or doesn't hear. While a phone shows directions it also favours
the route on screen. The dot is the weighted average around the most likely spot. Floors without a
hallway file fall back to plain trilateration.

Why: with scanners strung along a hallway, plain trilateration can't tell which side of the line
you're on, and it lags. On the desk rig (3 scanners, entrance → 105) it averaged 10–11 m of error.
The hallway filter averages 1.2–1.5 m once the rig's own ~3 s delay is removed (3.2–3.6 m including
it), with no jumps over ~3 m. The settings live in `model` and can be changed live with
`POST /api/model` (`hallways`, `rssiSigma`, `walkSpeed`, `momentum`, `velMemory`, `avgRadius`,
`routePrior`, `switchRatio`).

**Scanner placement matters as much as the math:** put the first and last scanner at the two ends of
the route, not a few metres inside it. Past an end scanner, "3 m before it" and "3 m after it" look
the same.

## Testing without walking

- `node tracking/rig/eval.mjs` simulates the walk to 105 with noisy signals and scores the tracker
  in about a second. Use it to compare settings or scanner layouts.
- `python tracking/rig/rig.py --tracker http://<pi>` is the hardware version. One board on USB plays
  the phone and the others act as scanners whose power is changed to match a virtual walk. It also
  posts the route like `/maps` does (`--no-nav` to skip). Needs 4 boards with scanner firmware and no
  bridge running. Afterwards set the scanners back with `mode scan`.

## Boards

`.\tracking\esp32\flash.ps1` flashes the scanner firmware to the first ESP32 it finds; `-Sketch tag` makes
a board a NAVTAG instead. Stop the bridge first (it holds the serial port). Defaults are for ESP32-C3. For a
classic ESP32, pass `-Board esp32:esp32:esp32`.

- **Scanner** (`esp32/scanner`): names itself `N-xxxx` from its MAC and appears in `/setup` the first time it reports.
  It reports over USB **and** over WiFi when it can reach the `navDrosdick` network. Change that over serial
  (`wifi <ssid> <pass>`, `server <url>`, `id <name>`, `mode scan|beacon|both`, `wifipower <dBm>`,
  `wifiscan`, `info`), e.g. for every plugged-in board:
  `python tracking/bridge/serial_bridge.py --cmd "server http://10.42.0.1/api/readings"`.
- **WiFi won't connect?** `info` shows `wifiStatus` (1 = network not found, 4/6 = can't join).
  Our ESP32-C3 boards can see the network but can't join at full WiFi power, so the firmware uses
  15 dBm (`wifipower 13` if one still won't join). `wifiscan` lists the networks a board can see.
- For the demo, scanners run `mode scan` (listen only; they still beacon once a second).
- **Tag** (`esp32/tag`): advertises `NAVTAG-1`. Power it from a USB power bank or phone charger and carry it.
  Give each tag its own name in `tag.ino`.

## Calibrate (do this in Drosdick, in the actual hallway)

1. `/setup` → place every scanner by tapping where it's mounted.
2. Stand **1 m** from a scanner with the tag → **Calibrate 1 m**.
3. Step back to a measured distance (5 m is good) → **Calibrate distance**.
4. **Map scale** → tape-measure a hallway, tap its two ends, enter the length.
5. Walk the route and watch `/live`. If one scanner reads strong or weak, re-run step 2 for that scanner
   with "use for all scanners" unticked.

Everything is saved to `nodes.json` on the server. On the Pi that's `/opt/navdrosdick/nodes.json`, and redeploys keep it.
To copy it into the repo: `scp pi@navdrosdick.local:/opt/navdrosdick/nodes.json tracking/server/`.

## Pi

`.\tracking\pi\deploy.ps1` builds the site and installs the server, the USB bridge (both systemd services)
and the `navDrosdick` access point (`sudo nav-ap-on` / `nav-ap-off`). With the AP on: phones join
`navDrosdick` / `drosdick` and open `http://10.42.0.1/maps`. It needs the Pi password for `sudo`.

`.\tracking\pi\deploy.ps1 -Quick` updates only the server code and the website, with no password, and
keeps the calibration. Use it for every change after the first install. Add `-PiHost <address>` if the Pi
isn't reachable as `navdrosdick.local`.

The Pi's own network starts by itself about a minute after boot when no known WiFi is around (it knows
the home WiFi it was set up on). The tracker starts on boot too.

The site has no internet on the Pi's network, so the map uses `public/data/building.json` instead of Supabase.
Refresh that copy with `npm run snapshot` (with the Supabase keys in `.env.local` it copies the live
database; without them it builds from `public/data/FirstFloor2.csv`).
