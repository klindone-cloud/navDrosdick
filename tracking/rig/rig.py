"""Hardware-in-the-loop test rig for live tracking, run at a desk.

One board plays the phone (RECEIVER, "mode scan", on USB). The other boards are
beacons ("mode beacon") sitting next to it. A virtual person walks the demo route
on the floor-1 map; every moment the rig sets each beacon's transmit power so
the receiver hears it as if the person were really that far from it (about
-25 dB per 10x distance). Readings go to the tracking server exactly like real
ones, and the rig scores the server's position against the truth.

    python tracking/rig/rig.py                      # tracker on localhost:8080
    python tracking/rig/rig.py --virtual V5         # add a software-only node too
    python tracking/rig/rig.py --set posSmoothing=0.6 --set rssiSmoothing=0.5

Needs: pyserial, bleak. Stop serial_bridge.py first (the rig owns the ports).
"""
import argparse
import asyncio
import json
import math
import os
import random
import statistics
import sys
import threading
import time
import urllib.request

import serial
from serial.tools import list_ports

sys.path.insert(0, os.path.dirname(__file__))
from nodes_ble import find as ble_find, send as ble_send  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

# where each node would be mounted for the demo route (map px, floor 1)
LAYOUT = {
    "N2": ("Rig: front entrance", 318, 835),
    "N3": ("Rig: main hall east of atrium", 600, 597),
    "N4": ("Rig: outside 105", 975, 597),
}
ROUTE_NODES = ["entrance", "vestibule", "w690", "w597", "atrium_s", "s640", "c597", "e900"]
ROUTE_END = (975, 580)  # door of 105

RX_1M = -38          # what the receiver should hear at 1 virtual metre
PATH_LOSS_N = 2.5    # dB per decade = 10 * N
WALK_MPS = 1.3
LO_DBM, HI_DBM, BASE_DBM = -24, 21, 9   # ESP32-C3 beacon power range
VIRTUAL_NOISE_DB = 3
VIRTUAL_HZ = 4        # real boards report 3-6 readings/s
TAG = f"RIG-{int(time.time()) % 100000}"  # fresh tag each run: no leftover position


async def ahttp(method, url, body=None):
    return await asyncio.to_thread(http, method, url, body)


def http(method, url, body=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=3) as res:
        return json.loads(res.read() or b"{}")


# ---------- the virtual walk ----------

def load_route():
    g = json.load(open(os.path.join(ROOT, "public", "data", "routes-floor1.json"), encoding="utf-8"))
    pos = {n["id"]: (n["x"], n["y"]) for n in g["nodes"]}
    pts = [pos[n] for n in ROUTE_NODES] + [ROUTE_END]
    edges = [(pos[a], pos[b]) for a, b in g["edges"]]
    return pts, edges


class Walk:
    def __init__(self, pts, px_per_m, wait_start=6, wait_end=8):
        self.pts, self.ppm = pts, px_per_m
        self.wait_start, self.wait_end = wait_start, wait_end
        self.lens = [math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1)]
        self.total = sum(self.lens)
        self.duration = wait_start + self.total / (WALK_MPS * px_per_m) + wait_end
        self.t0 = None

    def at(self, t):
        d = max(0.0, (t - self.wait_start)) * WALK_MPS * self.ppm
        for (a, b), L in zip(zip(self.pts, self.pts[1:]), self.lens):
            if d <= L:
                f = d / L if L else 0
                return (a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]))
            d -= L
        return self.pts[-1]

    def now(self):
        return self.at(time.time() - self.t0)


def desired_rssi(person, node_xy, ppm):
    meters = max(math.dist(person, node_xy) / ppm, 0.5)
    return RX_1M - 10 * PATH_LOSS_N * math.log10(meters)


STICKINESS = 0.35  # same as src/data/routing.js


def snap(edges, p, prev=None):
    best = None
    for a, b in edges:
        dx, dy = b[0] - a[0], b[1] - a[1]
        L2 = dx * dx + dy * dy or 1
        t = max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2))
        q = (a[0] + t * dx, a[1] + t * dy)
        d = math.dist(p, q) + (STICKINESS * math.dist(q, prev) if prev else 0)
        if best is None or d < best[0]:
            best = (d, q)
    return best[1]


# ---------- boards ----------

def esp_ports():
    return [p.device for p in list_ports.comports() if p.vid in (0x303A, 0x10C4, 0x1A86)]


class SerialBoard:
    """A board on USB: send commands, read its @R/@I lines in a thread."""

    def __init__(self, port):
        s = serial.Serial()
        s.port, s.baudrate, s.timeout, s.dtr, s.rts = port, 115200, 0.2, False, False
        s.open()
        self.s, self.port, self.id, self.lines = s, port, None, []
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        self.cmd("info")

    def _read(self):
        buf = b""
        while True:
            try:
                buf += self.s.read(512)
            except serial.SerialException:
                return
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("@I "):
                    self.id = json.loads(line[3:]).get("node")
                elif line.startswith("@R "):
                    with self.lock:
                        self.lines.append((time.time(), json.loads(line[3:])))

    def cmd(self, text):
        self.s.write((text + "\n").encode())

    def take(self):
        with self.lock:
            out, self.lines = self.lines, []
        return out


# ---------- the run ----------

async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tracker", default="http://127.0.0.1:8080")  # "localhost" costs 2 s per call on Windows
    ap.add_argument("--receiver", default="N1")
    ap.add_argument("--virtual", action="append", default=[], help="software-only nodes from LAYOUT, e.g. V5")
    ap.add_argument("--set", action="append", default=[], help="tracker model setting, e.g. posSmoothing=0.6")
    ap.add_argument("--out", help="write per-tick results as JSON here")
    ap.add_argument("--no-nav", action="store_true", help="don't act like a phone following directions")
    ap.add_argument("--layout", help='override node spots, e.g. "N2=325,800;N3=550,597;N4=960,597"')
    args = ap.parse_args()
    if args.layout:
        LAYOUT.clear()
        for part in args.layout.split(";"):
            node, xy = part.split("=")
            x, y = (float(v) for v in xy.split(","))
            LAYOUT[node] = (f"Rig: {node}", x, y)
    api = args.tracker.rstrip("/") + "/api"

    # boards on USB
    usb = {}
    for port in esp_ports():
        try:
            b = SerialBoard(port)
        except serial.SerialException as err:
            sys.exit(f"{port} is busy ({err}); stop serial_bridge.py first")
        for _ in range(30):
            if b.id:
                break
            await asyncio.sleep(0.1)
        if b.id:
            usb[b.id] = b
    if args.receiver not in usb:
        sys.exit(f"receiver {args.receiver} not on USB (found {list(usb)})")
    rx = usb[args.receiver]
    rx.cmd("mode scan")

    ble = await ble_find(8)
    beacons = [n for n in LAYOUT if n not in args.virtual and (n in usb or n in ble)]
    missing = [n for n in LAYOUT if n not in args.virtual and n not in beacons]
    print(f"receiver {args.receiver} on {rx.port}; beacons: " +
          ", ".join(f"{n} ({'USB' if n in usb else 'BLE'})" for n in beacons) +
          (f"; virtual: {', '.join(args.virtual)}" if args.virtual else "") +
          (f"; NOT FOUND: {', '.join(missing)}" if missing else ""))

    async def set_power(node, dbm):
        if node in usb:
            usb[node].cmd(f"txpower {dbm}")
        else:
            await ble_send(ble[node], f"txpower {dbm}")

    for n in beacons:
        if n in usb:
            usb[n].cmd("mode beacon")
        await set_power(n, BASE_DBM)

    # tracker: place the rig layout, take the receiver off the map
    model = http("GET", f"{api}/nodes").get("model", {})
    changes = {}
    for kv in args.set:
        k, v = kv.split("=")
        changes[k] = float(v)
    model = http("POST", f"{api}/model", {**changes}).get("model", model) if changes else model
    ppm = model.get("pxPerMeter", 13)
    http("POST", f"{api}/nodes/{args.receiver}", {"x": None, "y": None})
    for n in beacons + args.virtual:
        name, x, y = LAYOUT[n]
        http("POST", f"{api}/nodes/{n}", {"name": name, "x": x, "y": y, "floor": 1})

    # calibrate: what the receiver hears from each beacon at BASE_DBM
    print("calibrating 6 s...")
    rx.take()
    await asyncio.sleep(6)
    heard = {}
    for _, msg in rx.take():
        for r in msg["readings"]:
            heard.setdefault(r["tag"].replace("NAVNODE-", ""), []).append(r["rssi"])
    base = {n: statistics.median(heard[n]) for n in beacons if heard.get(n)}
    for n in beacons:
        if n not in base:
            sys.exit(f"receiver can't hear {n}; move it closer")
    print("baseline at +9 dBm:", base)
    # tell the tracker the virtual model so distances come out right
    http("POST", f"{api}/model", {"txPower": RX_1M, "pathLossExponent": PATH_LOSS_N})

    pts, edges = load_route()
    walk = Walk(pts, ppm)
    print(f"walking {walk.total / ppm:.0f} m in {walk.duration:.0f} s (live view: /live)")
    walk.t0 = time.time()
    results = []
    done = asyncio.Event()
    latest = {"est": None}

    def remaining_route():
        """what /maps would draw: from the dot (snapped onto the route) to the door"""
        est = latest["est"]
        if not est:
            return [list(p) for p in pts]
        best = (float("inf"), 1, pts[0])
        for i in range(1, len(pts)):
            (ax, ay), (bx, by) = pts[i - 1], pts[i]
            dx, dy = bx - ax, by - ay
            L2 = dx * dx + dy * dy or 1
            t = max(0, min(1, ((est[0] - ax) * dx + (est[1] - ay) * dy) / L2))
            q = (ax + t * dx, ay + t * dy)
            d = math.dist(est, q)
            if d < best[0]:
                best = (d, i, q)
        return [list(best[2])] + [list(p) for p in pts[best[1]:]]

    async def navigate():
        """like a phone on /maps with directions open: report the route every 3 s"""
        while not done.is_set():
            try:
                await ahttp("POST", f"{api}/nav", {"tag": TAG, "room": "105", "roomName": "Rig walk", "route": remaining_route()})
            except Exception as err:
                print(f"  nav post failed ({err})")
            await asyncio.sleep(3)

    async def drive(node):
        """keep one beacon's power matched to the person's distance"""
        last = None
        while not done.is_set():
            want = desired_rssi(walk.now(), LAYOUT[node][1:], ppm)
            dbm = int(round((BASE_DBM + want - base[node] - LO_DBM) / 3)) * 3 + LO_DBM
            dbm = max(LO_DBM, min(HI_DBM, dbm))
            if dbm != last:
                try:
                    await set_power(node, dbm)
                    last = dbm
                except Exception as err:
                    print(f"  {node}: power change failed ({err})")
            await asyncio.sleep(0.4 if node in usb else 0.2)

    async def forward():
        """receiver readings -> tracker, as if each beacon heard the phone"""
        while not done.is_set():
            for _, msg in rx.take():
                for r in msg["readings"]:
                    node = r["tag"].replace("NAVNODE-", "")
                    if node in beacons:
                        await ahttp("POST", f"{api}/readings", {"node": node, "readings": [{"tag": TAG, "rssi": r["rssi"]}]})
            for v in args.virtual:
                rssi = desired_rssi(walk.now(), LAYOUT[v][1:], ppm) + random.gauss(0, VIRTUAL_NOISE_DB)
                if rssi > -95:
                    await ahttp("POST", f"{api}/readings", {"node": v, "readings": [{"tag": TAG, "rssi": round(rssi)}]})
            await asyncio.sleep(1 / VIRTUAL_HZ)

    async def score():
        while time.time() - walk.t0 < walk.duration:
            t = time.time() - walk.t0
            truth = walk.at(t)
            state = await ahttp("GET", f"{api}/state")
            tag = next((g for g in state["tags"] if g["id"] == TAG), None)
            if os.environ.get("RIG_DEBUG"):
                print(f"  t={t:5.1f} truth=({truth[0]:.0f},{truth[1]:.0f}) tag={tag and (tag['x'], tag['y'], [(h['node'], h['rssi']) for h in tag['heardBy']])}")
            if tag and tag["x"] is not None:
                est = (tag["x"], tag["y"])
                latest["est"] = est
                results.append({"t": t, "truth": truth, "est": est,
                                "snapped": snap(edges, est, results[-1]["snapped"] if results else None)})
            await asyncio.sleep(0.5)
        done.set()

    # warm-up: put every beacon at its starting power and let the receiver settle,
    # so the first readings the tracker gets aren't left over from calibration
    drivers = [asyncio.create_task(drive(n)) for n in beacons]
    await asyncio.sleep(3)
    rx.take()
    walk.t0 = time.time()
    await asyncio.gather(score(), forward(), *drivers, *([] if args.no_nav else [navigate()]))
    if not args.no_nav:
        http("POST", f"{api}/nav", {"tag": TAG, "room": None})

    # report
    if not results:
        sys.exit(f"tracker never produced a position for {TAG}")

    def err(r, key, lag=0.0):
        return math.dist(walk.at(max(0, r["t"] - lag)), r[key]) / ppm

    raw = [err(r, "est") for r in results]
    snapped = [err(r, "snapped") for r in results]
    lags = [x / 2 for x in range(0, 13)]
    best_lag = min(lags, key=lambda L: statistics.mean(err(r, "snapped", L) for r in results))
    jumps = [math.dist(a["snapped"], b["snapped"]) / ppm for a, b in zip(results, results[1:])]
    pct = lambda a, q: sorted(a)[min(len(a) - 1, int(q * len(a)))]
    report = {
        "samples": len(results),
        "error_m": {"mean": round(statistics.mean(raw), 2), "p90": round(pct(raw, 0.9), 2)},
        "snapped_error_m": {"mean": round(statistics.mean(snapped), 2), "p90": round(pct(snapped, 0.9), 2)},
        "lag_s": best_lag,
        "snapped_error_if_no_lag_m": round(statistics.mean(err(r, "snapped", best_lag) for r in results), 2),
        "max_jump_per_0.5s_m": round(max(jumps), 2) if jumps else 0,
        "model": http("GET", f"{api}/nodes")["model"],
    }
    print(json.dumps(report, indent=2))
    if args.out:
        json.dump({"report": report, "ticks": results}, open(args.out, "w"))

    for n in beacons:
        await set_power(n, BASE_DBM)


if __name__ == "__main__":
    asyncio.run(main())
