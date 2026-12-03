// navDrosdick live tracking server. Runs on the Raspberry Pi (or any computer
// for testing). No npm dependencies; just `node server.mjs`.
//
//   POST /api/readings  <- ESP32 scanners send what they hear
//   GET  /api/stream    -> live positions for the website (Server-Sent Events)
//   GET  /api/state     -> one-off JSON snapshot (handy for debugging)
//   GET  /api/nodes     -> scanner layout from nodes.json
//   GET  /*             -> the built website (dist/), so phones on the Pi's
//                          WiFi can open http://10.42.0.1

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTracker } from "./positioning.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const NODES_FILE = process.env.NODES_FILE ?? path.join(here, "nodes.json");
const DIST_DIR = process.env.DIST_DIR ??
    [path.join(here, "dist"), path.join(here, "..", "..", "dist")].find((d) => fs.existsSync(d));
const TICK_MS = 500;

const config = JSON.parse(fs.readFileSync(NODES_FILE, "utf8"));
const tracker = createTracker(config);
const clients = new Set();

// ---------- helpers ----------

function sendJson(res, status, body) {
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify(body));
}

function readBody(req, limit = 16 * 1024) {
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

// Accepts either
//   {"node":"N1","readings":[{"tag":"NAVTAG-1","rssi":-61}, ...]}
// or a single reading
//   {"node":"N1","tag":"NAVTAG-1","rssi":-61}
// An empty readings array is a heartbeat ("I'm alive, heard nothing").
function handleReadings(body) {
    const msg = JSON.parse(body);
    const nodeId = String(msg.node ?? "");
    if (!tracker.hasNode(nodeId)) return { ok: false, error: `unknown node "${nodeId}" (add it to nodes.json)` };

    const list = Array.isArray(msg.readings) ? msg.readings : msg.tag ? [msg] : [];
    tracker.markNodeSeen(nodeId);
    let accepted = 0;
    for (const r of list) {
        const rssi = Number(r.rssi);
        if (typeof r.tag !== "string" || !Number.isFinite(rssi) || rssi > 0 || rssi < -120) continue;
        tracker.addReading(nodeId, r.tag.slice(0, 32), rssi);
        accepted++;
    }
    return { ok: true, accepted };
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
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://x");

    try {
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, POST",
                "Access-Control-Allow-Headers": "Content-Type",
            });
            return res.end();
        }

        if (pathname === "/api/readings" && req.method === "POST") {
            const result = handleReadings(await readBody(req));
            return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (pathname === "/api/stream" && req.method === "GET") {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
                "Access-Control-Allow-Origin": "*",
            });
            res.write(`retry: 3000\n\n`);
            res.write(`data: ${JSON.stringify(tracker.snapshot())}\n\n`);
            clients.add(res);
            req.on("close", () => clients.delete(res));
            return;
        }

        if (pathname === "/api/state") return sendJson(res, 200, tracker.snapshot());
        if (pathname === "/api/nodes") return sendJson(res, 200, config);
        if (pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "not found" });

        return serveStatic(req, res);
    } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
    }
});

// push the latest positions to every open map twice a second
setInterval(() => {
    if (clients.size === 0) return;
    const line = `data: ${JSON.stringify(tracker.snapshot())}\n\n`;
    for (const res of clients) res.write(line);
}, TICK_MS);

server.listen(PORT, "0.0.0.0", () => {
    console.log(`navDrosdick tracker listening on port ${PORT}`);
    console.log(`  scanners in layout: ${config.nodes.map((n) => n.id).join(", ")}`);
    console.log(`  serving website from: ${DIST_DIR ?? "(none - run npm run build)"}`);
});
