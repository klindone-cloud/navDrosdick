// Pretends to be the ESP32 scanners so the whole pipeline can be tested
// before the hardware arrives. A fake tag walks a route through floor 1; for
// every scanner in nodes.json we compute a noisy RSSI from the distance and
// POST it to the server exactly like the firmware does.
//
//   node tracking/simulator/simulate.mjs                 (server on localhost:8080)
//   node tracking/simulator/simulate.mjs http://10.42.0.1 (server on the Pi)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = (process.argv[2] ?? "http://localhost:8080").replace(/\/$/, "");
const config = JSON.parse(fs.readFileSync(path.join(here, "..", "server", "nodes.json"), "utf8"));

const PX_PER_METER = 13;    // rough scale of the floor plan
const RANGE_M = 30;         // scanners don't hear a tag farther than this
const NOISE_DB = 4;         // indoor RSSI jitter
const WALK_SPEED = 1.4 * PX_PER_METER; // px per second (normal walking pace)
const TX = config.model.txPower, N = config.model.pathLossExponent;

// entrance -> Learning Commons -> east corridor -> back
const ROUTE = [
    [350, 760], [350, 640], [530, 600], [530, 420], [530, 600],
    [870, 600], [1130, 598], [1440, 598], [1130, 598], [870, 600], [530, 600], [350, 640],
];

function gauss() {
    return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

// precompute segment lengths so we can sample position by distance travelled
const segs = ROUTE.slice(1).map((p, i) => {
    const a = ROUTE[i];
    return { a, b: p, len: Math.hypot(p[0] - a[0], p[1] - a[1]) };
});
const total = segs.reduce((s, x) => s + x.len, 0);

function positionAt(dist) {
    let d = dist % total;
    for (const s of segs) {
        if (d <= s.len) {
            const f = d / s.len;
            return [s.a[0] + f * (s.b[0] - s.a[0]), s.a[1] + f * (s.b[1] - s.a[1])];
        }
        d -= s.len;
    }
    return ROUTE[0];
}

const start = Date.now();
let errors = 0;

async function tick() {
    const [x, y] = positionAt(((Date.now() - start) / 1000) * WALK_SPEED);

    await Promise.all(config.nodes.map(async (node) => {
        const meters = Math.max(Math.hypot(node.x - x, node.y - y) / PX_PER_METER, 0.3);
        const readings = [];
        if (node.floor === 1 && meters <= RANGE_M) {
            const rssi = TX - 10 * N * Math.log10(meters) + gauss() * NOISE_DB;
            readings.push({ tag: "NAVTAG-SIM", rssi: Math.round(rssi) });
        }
        try {
            const res = await fetch(`${SERVER}/api/readings`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ node: node.id, readings }),
            });
            if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
        } catch (err) {
            if (errors++ % 10 === 0) console.error(`POST failed for ${node.id}: ${err.message}`);
        }
    }));

    process.stdout.write(`\rtrue position: (${Math.round(x)}, ${Math.round(y)})   `);
}

console.log(`Simulating ${config.nodes.length} scanners + 1 walking tag -> ${SERVER}`);
setInterval(tick, 1000); // the real scanners report once a second too
tick();
