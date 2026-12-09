// navDrosdick live tracking server. Runs on the Raspberry Pi (or any computer
// for testing). No npm dependencies; just `node server.mjs`.
//
//   POST   /api/readings      <- scanners (WiFi) or serial_bridge.py (USB) send what they hear
//   GET    /api/stream        -> live positions for the website (Server-Sent Events)
//   GET    /api/state         -> one-off JSON snapshot (handy for debugging)
//   GET    /api/nodes         -> scanner layout + model
//   POST   /api/nodes/:id     <- place / rename a scanner   {name, floor, x, y, txPower}
//   DELETE /api/nodes/:id     <- forget a scanner
//   POST   /api/model         <- calibration {txPower, pathLossExponent, pxPerMeter}
//   GET    /api/samples       -> raw RSSI for calibration  ?tag=&node=&seconds=
//   GET    /api/info          -> this machine's addresses (for the QR code page)
//   POST   /api/nav           <- a phone started/stopped directions {tag, room, roomName, route}
//                                (shown on /live so advisors see the route too)
//   GET    /api/whoami        -> this phone's tag (PHONE-xxxx), from its Wi-Fi MAC
//   GET    /api/ping          -> 204; phones call it a few times a second so the
//                                scanners always have Wi-Fi packets to measure
//   GET    /api/phones        -> phones + MACs the scanners hear (debugging)
//   POST   /api/lights/hello  <- the ESP32 light controller checks in {id, ip, leds}
//   POST   /api/lights/send   <- send it a command {cmd: "route 1" | "zone 2" | "arrived" | "clear"}
//   GET    /api/lights        -> controller + current light pattern
//   /api/test/...             -> trial logger for the /test page (see demo.mjs)
//   GET    /*                 -> the built website (dist/), so phones on the Pi's
//                                WiFi can open http://10.42.0.1
//
// Tracking mode: model.tracking = "zones" (default, final-demo Goal 1: the
// loudest scanner wins) or "hallway" (the continuous hallway filter).
//
// New scanners are added to nodes.json automatically the first time they
// report; place them on the map from /setup. Set ADMIN_KEY to require a key
// for the setup/calibration endpoints (the website asks for it once).

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTracker } from "./positioning.mjs";
import { createZoneTracker } from "./zones.mjs";
import { createPhones, createLights, createTests } from "./demo.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const NODES_FILE = process.env.NODES_FILE ?? path.join(here, "nodes.json");
const ADMIN_KEY = process.env.ADMIN_KEY ?? "";
const DIST_DIR = process.env.DIST_DIR ??
    [path.join(here, "dist"), path.join(here, "..", "..", "dist")].find((d) => fs.existsSync(d));
const TICK_MS = 500;
const MAX_NODES = 64;
const NODE_ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

let config = loadConfig();
const graphs = loadGraphs();
const hallwayTracker = createTracker(() => config, { graphs, getRoute: (tag) => navs.get(tag)?.route ?? null });
const zoneTracker = createZoneTracker(() => config);
const zonesOn = () => (config.model?.tracking ?? "zones") !== "hallway";
// both get every reading, so switching modes live (POST /api/model {tracking}) loses nothing
const tracker = {
    addReading: (...a) => { zoneTracker.addReading(...a); hallwayTracker.addReading(...a); },
    addSample: (...a) => { zoneTracker.addSample(...a); hallwayTracker.addSample(...a); },
    markNodeSeen: (...a) => { zoneTracker.markNodeSeen(...a); hallwayTracker.markNodeSeen(...a); },
    forgetNode: (...a) => { zoneTracker.forgetNode(...a); hallwayTracker.forgetNode(...a); },
    getSamples: (...a) => hallwayTracker.getSamples(...a),
    snapshot: (...a) => (zonesOn() ? zoneTracker : hallwayTracker).snapshot(...a),
};
const phones = createPhones();
const tests = createTests(process.env.TESTS_FILE ?? path.join(path.dirname(NODES_FILE), "tests.json"), () => zoneTracker);
const lights = createLights((r) => tests.lights(r));

// 1-based position of a tag's zone in walking order (nodes.json order), for the lights
function zoneIndexOf(tag) {
    const z = zoneTracker.zoneOf(tag);
    if (!z) return null;
    const placed = config.nodes.filter((n) => Number.isFinite(n.x) && Number.isFinite(n.y))
        .map((n, i) => ({ id: n.id, k: Number.isFinite(n.order) ? n.order : i })).sort((a, b) => a.k - b.k);
    const i = placed.findIndex((n) => n.id === z);
    return i < 0 ? null : i + 1;
}
const clients = new Set();
const navs = new Map(); // tag -> {tag, room, roomName, t}
const NAV_TTL_MS = 30 * 1000; // phones re-send every 10 s while navigating

function snapshot() {
    const snap = tracker.snapshot();
    const now = Date.now();
    for (const [tag, nav] of navs) if (now - nav.t > NAV_TTL_MS) navs.delete(tag);
    snap.navs = [...navs.values()];
    snap.tracking = zonesOn() ? "zones" : "hallway";
    snap.lights = lights.info();
    return snap;
}

// ---------- config (nodes.json) ----------

function loadConfig() {
    try {
        const cfg = JSON.parse(fs.readFileSync(NODES_FILE, "utf8"));
        cfg.nodes = Array.isArray(cfg.nodes) ? cfg.nodes : [];
        cfg.model = cfg.model ?? {};
        return cfg;
    } catch (err) {
        if (err.code !== "ENOENT") console.error(`could not read ${NODES_FILE}: ${err.message}`);
        return { model: {}, nodes: [] };
    }
}

// hallway graphs (routes-floorN.json) keep positions on the hallways; the site
// ships them in dist/data, and the repo has them in public/data
function loadGraphs() {
    const out = {};
    const dirs = [DIST_DIR && path.join(DIST_DIR, "data"), path.join(here, "..", "..", "public", "data")];
    for (const dir of dirs.filter((d) => d && fs.existsSync(d))) {
        for (const file of fs.readdirSync(dir).filter((f) => /^routes-floor\d+\.json$/.test(f))) {
            try {
                const g = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
                if (Number.isFinite(g.floor) && !(g.floor in out)) out[g.floor] = g;
            } catch (err) {
                console.error(`could not read ${file}: ${err.message}`);
            }
        }
    }
    return out;
}

let saveTimer = null;
function saveConfig() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        const tmp = NODES_FILE + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
        fs.renameSync(tmp, NODES_FILE);
    }, 200);
}

function ensureNode(nodeId) {
    if (config.nodes.some((n) => n.id === nodeId)) return true;
    if (!NODE_ID_RE.test(nodeId) || config.nodes.length >= MAX_NODES) return false;
    config.nodes.push({ id: nodeId, name: nodeId, floor: 1, x: null, y: null });
    console.log(`new scanner ${nodeId}: open /setup to place it on the map`);
    saveConfig();
    return true;
}

// ---------- helpers ----------

const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
};

function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS });
    res.end(JSON.stringify(body));
}

function readBody(req, limit = 32 * 1024) {
    return new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (chunk) => {
            data += chunk;
            if (data.length > limit) {
                reject(new Error("body too large"));
                req.destroy();
            }
        });
        req.on("end", () => resolve(data));
        req.on("error", reject);
    });
}

async function readJson(req) {
    const text = await readBody(req);
    return text ? JSON.parse(text) : {};
}

function isAdmin(req) {
    return !ADMIN_KEY || req.headers["x-admin-key"] === ADMIN_KEY;
}

const num = (v) => (v === null || v === "" || v === undefined ? null : Number(v));

// Accepts either
//   {"node":"N1","readings":[{"tag":"NAVTAG-1","rssi":-61}, ...]}
// or a single reading
//   {"node":"N1","tag":"NAVTAG-1","rssi":-61}
// An empty readings array is a heartbeat ("I'm alive, heard nothing").
function handleReadings(msg) {
    const nodeId = String(msg.node ?? "");
    if (!ensureNode(nodeId)) return { ok: false, error: `bad or too many node ids ("${nodeId}")` };

    const list = Array.isArray(msg.readings) ? msg.readings : msg.tag ? [msg] : [];
    tracker.markNodeSeen(nodeId);
    let accepted = 0;
    for (const r of list) {
        const rssi = Number(r.rssi);
        if (typeof r.tag !== "string" || !Number.isFinite(rssi) || rssi > 0 || rssi < -120) continue;
        // another node's beacon: keep for calibration, don't track it as a tag
        if (r.tag.startsWith("NAVNODE-")) tracker.addSample(r.tag.slice(0, 32), nodeId, rssi);
        else if (r.tag.startsWith("MAC:")) {
            // Wi-Fi sniffing scanner: only phones that opened the site count
            const tag = phones.tagForReading(nodeId, r.tag, rssi);
            if (tag) tracker.addReading(nodeId, tag, rssi);
        } else tracker.addReading(nodeId, r.tag.slice(0, 32), rssi);
        accepted++;
    }
    return { ok: true, accepted };
}

function updateNode(nodeId, body) {
    if (!ensureNode(nodeId)) return { ok: false, error: "bad node id" };
    const node = config.nodes.find((n) => n.id === nodeId);
    if (typeof body.name === "string") node.name = body.name.slice(0, 60);
    for (const key of ["x", "y", "floor", "txPower", "order"]) {
        if (!(key in body)) continue;
        const v = num(body[key]);
        if (v !== null && !Number.isFinite(v)) return { ok: false, error: `${key} must be a number` };
        if (v === null && (key === "txPower" || key === "order")) delete node[key];
        else node[key] = v === null ? null : Math.round(v * 10) / 10;
    }
    saveConfig();
    return { ok: true, node };
}

function updateModel(body) {
    const limits = { txPower: [-100, -20], pathLossExponent: [1, 6], pxPerMeter: [1, 200],
                     rssiSmoothing: [0.05, 1], posSmoothing: [0.05, 1], maxNodes: [1, 8], maxSpeed: [0.5, 10],
                     hallways: [0, 1], rssiSigma: [1, 20], walkSpeed: [0.3, 5], momentum: [0, 1], switchRatio: [1, 10], routePrior: [0, 1], velMemory: [0.3, 10], avgRadius: [0.5, 30],
                     zoneWindowMs: [200, 5000], zoneHystDb: [0, 20], zoneDwellMs: [0, 5000], zoneLostMs: [500, 10000], zoneSkipFactor: [1, 10] };
    if ("tracking" in body) {
        if (body.tracking !== "zones" && body.tracking !== "hallway") return { ok: false, error: "tracking must be zones or hallway" };
        config.model.tracking = body.tracking;
    }
    for (const [key, [lo, hi]] of Object.entries(limits)) {
        if (!(key in body)) continue;
        const v = Number(body[key]);
        if (!Number.isFinite(v) || v < lo || v > hi) return { ok: false, error: `${key} must be ${lo}..${hi}` };
        config.model[key] = Math.round(v * 100) / 100;
    }
    saveConfig();
    return { ok: true, model: config.model };
}

function median(list) {
    if (!list.length) return null;
    const s = [...list].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function lanAddresses() {
    return Object.values(os.networkInterfaces()).flat()
        .filter((a) => a && a.family === "IPv4" && !a.internal)
        .map((a) => a.address);
}

const MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
    ".json": "application/json", ".csv": "text/csv", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2",
};

function serveStatic(req, res) {
    if (!DIST_DIR) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        return res.end("No dist/ folder found. Run `npm run build` (the API still works).");
    }
    const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = path.normalize(path.join(DIST_DIR, urlPath));
    if (!file.startsWith(DIST_DIR)) {
        res.writeHead(403);
        return res.end();
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(DIST_DIR, "index.html"); // SPA fallback for /maps etc.
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        // hashed assets can be cached; index.html must not be
        "Cache-Control": file.includes(`${path.sep}assets${path.sep}`) ? "max-age=31536000, immutable" : "no-cache",
    });
    fs.createReadStream(file).pipe(res);
}

// ---------- captive portal (Goal 2) ----------
// With the Pi's DNS answering every name with 10.42.0.1 (sudo nav-captive-on),
// an iPhone that joins navDrosdick asks captive.apple.com/hotspot-detect.html,
// gets this page instead of "Success", and opens the sign-in sheet, which goes
// straight to the directions. Any other unknown host name lands here too.
const GO_URL = process.env.GO_URL ?? "http://10.42.0.1/go";
const OWN_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[.*\]|localhost|nav\.drosdick|.*\.local)$/i;
function isCaptiveProbe(req, pathname) {
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
    if (["/hotspot-detect.html", "/library/test/success.html", "/generate_204", "/gen_204", "/ncsi.txt", "/connecttest.txt"].includes(pathname)) return true;
    return Boolean(host) && !OWN_HOST.test(host) && host.toLowerCase() !== os.hostname().toLowerCase();
}
function serveCaptive(res) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Navigating Drosdick</title><meta http-equiv="refresh" content="0; url=${GO_URL}"></head>
<body style="font-family:-apple-system,sans-serif;text-align:center;padding:40px">
<h1>Navigating Drosdick</h1><p><a href="${GO_URL}" style="font-size:22px">Open directions</a></p>
<script>location.replace(${JSON.stringify(GO_URL)})</script></body></html>`);
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const { pathname } = url;

    try {
        if (req.method === "OPTIONS") {
            res.writeHead(204, CORS);
            return res.end();
        }

        if (pathname === "/api/readings" && req.method === "POST") {
            const result = handleReadings(await readJson(req));
            return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (pathname === "/api/stream" && req.method === "GET") {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache, no-transform",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
                ...CORS,
            });
            res.write(`retry: 3000\n\n`);
            res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
            clients.add(res);
            req.on("close", () => clients.delete(res));
            return;
        }

        if (pathname === "/api/state") return sendJson(res, 200, snapshot());
        if (pathname === "/api/nodes" && req.method === "GET") return sendJson(res, 200, config);
        if (pathname === "/api/info") {
            return sendJson(res, 200, { hostname: os.hostname(), ips: lanAddresses(), port: PORT,
                                        adminKeyRequired: Boolean(ADMIN_KEY) });
        }
        if (pathname === "/api/samples") {
            const list = tracker.getSamples(url.searchParams.get("tag") ?? "", url.searchParams.get("node") ?? "",
                                            Number(url.searchParams.get("seconds") ?? 8));
            return sendJson(res, 200, { count: list.length, median: median(list), samples: list });
        }

        if (pathname === "/api/nav" && req.method === "POST") {
            const body = await readJson(req);
            const tag = String(body.tag ?? "").slice(0, 32);
            if (!tag) return sendJson(res, 400, { ok: false, error: "tag required" });
            // route: the polyline the phone is drawing ([[x, y], ...]); the tracker favours it
            const route = Array.isArray(body.route) && body.route.length <= 400 &&
                body.route.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
                ? body.route.map(([x, y]) => [Math.round(x), Math.round(y)]) : null;
            const room = String(body.room ?? "").slice(0, 40);
            const prev = navs.get(tag);
            if (body.room) navs.set(tag, { tag, room, roomNumber: String(body.roomNumber ?? "").slice(0, 20),
                                           roomName: String(body.roomName ?? "").slice(0, 80), route, t: Date.now(),
                                           started: prev?.room === room ? prev.started : Date.now() });
            else navs.delete(tag);
            return sendJson(res, 200, { ok: true });
        }

        if (pathname === "/api/ping") {
            res.writeHead(204, { "Cache-Control": "no-store", ...CORS });
            return res.end();
        }
        if (pathname === "/api/whoami") return sendJson(res, 200, phones.whoami(req.socket.remoteAddress));
        if (pathname === "/api/phones" && req.method === "GET") return sendJson(res, 200, phones.list());
        if (pathname === "/api/phones" && req.method === "POST") {
            // claim a MAC by hand (e.g. a laptop test, where whoami can't see the ARP table)
            const body = await readJson(req);
            const r = phones.register(body.mac);
            return sendJson(res, r ? 200 : 400, r ? { ok: true, ...r } : { ok: false, error: "bad mac" });
        }
        if (pathname === "/api/lights" && req.method === "GET") return sendJson(res, 200, lights.info());
        if (pathname === "/api/lights/hello" && req.method === "POST") {
            return sendJson(res, 200, lights.hello(await readJson(req), req.socket.remoteAddress));
        }
        if (pathname === "/api/lights/send" && req.method === "POST") {
            const body = await readJson(req);
            const cmd = String(body.cmd ?? "");
            if (!/^(route \d+|zone \d+|arrived|clear)$/.test(cmd)) return sendJson(res, 400, { ok: false, error: "bad command" });
            return sendJson(res, 200, await lights.send(cmd, body.source === "test" ? "test" : "manual"));
        }
        if (pathname === "/api/test/report") return sendJson(res, 200, tests.report());
        if (pathname === "/api/test/csv") {
            res.writeHead(200, { "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=navdrosdick-trials.csv", ...CORS });
            return res.end(tests.csv());
        }
        if (pathname.startsWith("/api/test/") && req.method === "POST") {
            const body = await readJson(req);
            const kind = pathname.slice("/api/test/".length);
            const r = kind === "stand" ? tests.stand(body) : kind === "cross" ? tests.cross(body)
                : kind === "onboard" ? tests.onboard(body) : kind === "clear" ? tests.clear(body.kind)
                : kind === "remove" ? tests.remove(body.id) : { ok: false, error: "unknown test" };
            return sendJson(res, r.ok ? 200 : 400, r);
        }

        const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
        const mutating = (nodeMatch && (req.method === "POST" || req.method === "DELETE")) ||
                         (pathname === "/api/model" && req.method === "POST");
        if (mutating && !isAdmin(req)) return sendJson(res, 401, { ok: false, error: "admin key required" });

        if (nodeMatch && req.method === "POST") {
            const result = updateNode(decodeURIComponent(nodeMatch[1]), await readJson(req));
            return sendJson(res, result.ok ? 200 : 400, result);
        }
        if (nodeMatch && req.method === "DELETE") {
            const id = decodeURIComponent(nodeMatch[1]);
            config.nodes = config.nodes.filter((n) => n.id !== id);
            tracker.forgetNode(id);
            saveConfig();
            return sendJson(res, 200, { ok: true });
        }
        if (pathname === "/api/model" && req.method === "POST") {
            const result = updateModel(await readJson(req));
            return sendJson(res, result.ok ? 200 : 400, result);
        }
        if (pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "not found" });
        if (isCaptiveProbe(req, pathname)) return serveCaptive(res);

        return serveStatic(req, res);
    } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
    }
});

// the light controller follows whoever navigates to a lit destination
setInterval(() => {
    const now = Date.now();
    for (const [tag, nav] of navs) if (now - nav.t > NAV_TTL_MS) navs.delete(tag);
    lights.follow(navs, zoneIndexOf, config.nodes.filter((n) => Number.isFinite(n.x) && Number.isFinite(n.y)).length || 4);
}, 250);

// push the latest positions to every open map twice a second
setInterval(() => {
    if (clients.size === 0) return;
    const line = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of clients) res.write(line);
}, TICK_MS);

server.listen(PORT, "0.0.0.0", () => {
    console.log(`navDrosdick tracker listening on port ${PORT}`);
    console.log(`  scanners in layout: ${config.nodes.map((n) => n.id).join(", ") || "(none yet, they add themselves)"}`);
    console.log(`  layout file: ${NODES_FILE}${ADMIN_KEY ? "  (admin key required for setup)" : ""}`);
    console.log(`  serving website from: ${DIST_DIR ?? "(none - run npm run build)"}`);
    console.log(`  hallway maps for floors: ${Object.keys(graphs).join(", ") || "(none)"}`);
    for (const ip of lanAddresses()) console.log(`  http://${ip}:${PORT}`);
});
