// Scores the zone tracker (tracking/server/zones.mjs) on simulated walks from
// the front entrance to the first-floor restrooms, the way the Goal 1 test
// plan does: standing trials (accuracy) and boundary crossings (update time).
// No hardware; takes a second.   node tracking/rig/zones-eval.mjs [--source ble|wifi] [--seed 1]
//
// The radio model is deliberately pessimistic: log-distance path loss, slow
// shadowing (people, doors), fast fading per packet, and the walker's body
// blocking scanners behind them.

import { createZoneTracker } from "../server/zones.mjs";
import { DEMO_ZONES, DEMO_ROUTE } from "./demo-layout.mjs";

const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const SOURCE = arg("--source", "wifi");
let seed = Number(arg("--seed", 1));
const PPM = 13;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());

// wifi: phone transmits ~15 dBm, heard often; ble: C3 tag, weak, fewer packets
const RADIO = SOURCE === "wifi"
    ? { p1m: -42, n: 2.7, fade: 5, shadow: 4, body: 7, pktPerReport: 6, reportMs: 300, floor: -95 }
    : { p1m: -62, n: 2.7, fade: 6, shadow: 4, body: 9, pktPerReport: 6, reportMs: 1000, floor: -97 };

const ZONES = args.includes("--nodes") ? JSON.parse(arg("--nodes")) : DEMO_ZONES;
const nodes = ZONES.map((z) => ({ id: z.id, name: z.name, floor: 1, x: z.x, y: z.y }));
const overrides = JSON.parse(arg("--model", "{}"));
const config = { model: { ...overrides }, nodes };

// route geometry
const segs = [];
let total = 0;
for (let i = 1; i < DEMO_ROUTE.length; i++) {
    const [ax, ay] = DEMO_ROUTE[i - 1], [bx, by] = DEMO_ROUTE[i];
    const len = Math.hypot(bx - ax, by - ay);
    segs.push({ ax, ay, bx, by, s0: total, len });
    total += len;
}
const at = (s) => {
    s = Math.max(0, Math.min(total, s));
    const g = segs.find((q) => s <= q.s0 + q.len) ?? segs.at(-1);
    const f = g.len ? (s - g.s0) / g.len : 0;
    return { x: g.ax + (g.bx - g.ax) * f, y: g.ay + (g.by - g.ay) * f, dx: (g.bx - g.ax) / g.len, dy: (g.by - g.ay) / g.len };
};
// arc-length position of each node (closest route point)
const nodeS = nodes.map((n) => {
    let best = null;
    for (let s = 0; s <= total; s += 2) {
        const p = at(s), d = Math.hypot(p.x - n.x, p.y - n.y);
        if (!best || d < best.d) best = { s, d };
    }
    return best.s;
});
const truthZone = (s) => {
    let k = 0;
    for (let i = 1; i < nodes.length; i++) if (s > (nodeS[i - 1] + nodeS[i]) / 2) k = i;
    return nodes[k].id;
};
const boundaries = nodeS.slice(1).map((s, i) => (nodeS[i] + s) / 2);

function rssiAt(p, node, shadow, facingBack) {
    const d = Math.max(0.5, Math.hypot(p.x - node.x, p.y - node.y) / PPM);
    // is the scanner behind the walker? (the body is between phone and scanner)
    const vx = node.x - p.x, vy = node.y - p.y;
    const behind = (vx * p.dx + vy * p.dy) * (facingBack ? -1 : 1) < 0;
    const r = RADIO.p1m - 10 * RADIO.n * Math.log10(d) + shadow + (behind ? -RADIO.body : 0);
    return r;
}

function run(walk) {
    // walk(t) -> {s, facingBack}
    const tr = createZoneTracker(() => config);
    const shadows = nodes.map(() => 0);
    const out = [];
    const phase = nodes.map(() => rand() * RADIO.reportMs);
    for (let t = 0; t <= walk.duration; t += 50) {
        for (let k = 0; k < nodes.length; k++) shadows[k] = 0.98 * shadows[k] + Math.sqrt(1 - 0.98 ** 2) * RADIO.shadow * gauss();
        const { s, facingBack } = walk.at(t);
        const p = at(s);
        for (let k = 0; k < nodes.length; k++) {
            if (((t + phase[k]) % RADIO.reportMs) >= 50) continue;
            const mean = rssiAt(p, nodes[k], shadows[k], facingBack);
            const pk = [];
            for (let i = 0; i < RADIO.pktPerReport; i++) {
                const v = mean + RADIO.fade * gauss();
                if (v > RADIO.floor && rand() > 0.1) pk.push(Math.round(v));
            }
            if (!pk.length) continue;
            const avg = pk.reduce((a, b) => a + b, 0) / pk.length;
            tr.addReading(nodes[k].id, "T", Math.round((avg + Math.max(...pk)) / 2), t);
        }
        out.push({ t, s, zone: tr.zoneOf("T") });
    }
    return { trace: out, changes: tr.changes };
}

// --- standing trials: 20 per zone, at random spots at least 2 m inside the zone
let correct = 0, trials = 0;
const perZone = {};
for (let k = 0; k < nodes.length; k++) {
    const lo = k ? boundaries[k - 1] + 2 * PPM : 0;
    const hi = k < boundaries.length ? boundaries[k] - 2 * PPM : total;
    for (let i = 0; i < 20; i++) {
        const s = lo + rand() * (hi - lo);
        const facingBack = rand() < 0.5;
        const startS = Math.max(0, s - 6 * PPM); // walk up to the spot, then stand 10 s
        const r = run({ duration: 15000, at: (t) => ({ s: Math.min(s, startS + (t / 1000) * 1.4 * PPM), facingBack }) });
        const reported = r.trace.at(-1).zone;
        const ok = reported === nodes[k].id;
        correct += ok; trials++;
        perZone[nodes[k].id] = (perZone[nodes[k].id] ?? 0) + ok;
    }
}

// --- crossings: walk the whole route 10 times, time each boundary crossing
const lat = boundaries.map(() => []);
let wrongFlips = 0;
for (let i = 0; i < 10; i++) {
    const speed = 1.2 + rand() * 0.4; // m/s
    const dur = (total / PPM / speed) * 1000 + 4000;
    const r = run({ duration: dur, at: (t) => ({ s: (t / 1000) * speed * PPM, facingBack: false }) });
    boundaries.forEach((b, k) => {
        const tCross = (b / PPM / speed) * 1000;
        const to = nodes[k + 1].id;
        const ch = r.changes.find((c) => c.to === to && c.t >= tCross - 3000);
        lat[k].push(ch ? Math.max(0, ch.t - tCross) : Infinity);
    });
    // a change to a zone the walker isn't in, held > 1 s, counts as a wrong flip
    for (const c of r.changes) {
        const s = (c.t / 1000) * speed * PPM;
        if (c.to !== truthZone(s) && Math.abs(boundaries.reduce((m, b) => Math.min(m, Math.abs(b - s)), 1e9)) > 3 * PPM) wrongFlips++;
    }
}
const all = lat.flat();
const within = all.filter((x) => x <= 2000).length;
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
console.log(`source=${SOURCE} model=${JSON.stringify(overrides)}`);
console.log(`route ${(total / PPM).toFixed(0)} m, zones at ${nodeS.map((s) => (s / PPM).toFixed(0) + " m").join(", ")}`);
console.log(`standing: ${correct}/${trials} = ${((100 * correct) / trials).toFixed(0)}%  per zone ${JSON.stringify(perZone)}`);
console.log(`crossings within 2 s: ${within}/${all.length} = ${((100 * within) / all.length).toFixed(0)}%  median ${med(all)} ms  per boundary medians ${lat.map((l) => med(l)).join(", ")}`);
console.log(`wrong flips away from boundaries: ${wrongFlips}`);
