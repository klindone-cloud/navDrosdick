// Offline scorer for the tracker: a simulated walk from the front entrance to 105
// -> noisy RSSI at each scanner -> positioning.mjs on a fake clock. A whole walk
// takes about a second, so settings can be compared quickly before trying them
// on hardware with rig.py.
//
//   node tracking/rig/eval.mjs                                   # defaults
//   node tracking/rig/eval.mjs '{"momentum":0,"noise":8}'        # model overrides + sim options
//   node tracking/rig/eval.mjs '{}' "N2=318,835;N3=600,597;N4=975,597" 8
//
// Sim options: noise (dB, default 4), inputLag (s, 1), rate (reports/s per scanner, 3).
// Prints mean / p50 / p90 error (m), the biggest jumps, and when the first fix appeared.
// Set NOROUTE=1 to simulate a phone that isn't showing directions.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTracker } from "../server/positioning.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const graph = JSON.parse(fs.readFileSync(`${ROOT}/public/data/routes-floor1.json`, "utf8"));
const pos = Object.fromEntries(graph.nodes.map((n) => [n.id, [n.x, n.y]]));
const ROUTE = ["entrance", "vestibule", "w690", "w597", "atrium_s", "s640", "c597", "e900"].map((n) => pos[n]).concat([[975, 580]]);
const PPM = 13, TX = -59, N = 2.5, WALK = 1.3;
const over = JSON.parse(process.argv[2] ?? "{}");
const layout = (process.argv[3] ?? "N2=318,835;N3=600,597;N4=975,597").split(";").map((s) => {
    const [id, xy] = s.split("="); const [x, y] = xy.split(",").map(Number); return { id, x, y, floor: 1 };
});
const seeds = Number(process.argv[4] ?? 8);
const NOISE = Number(over.noise ?? 4), INPUT_LAG = Number(over.inputLag ?? 1.0), RATE = Number(over.rate ?? 3);
delete over.noise; delete over.inputLag; delete over.rate;

const lens = ROUTE.slice(1).map((b, i) => Math.hypot(b[0] - ROUTE[i][0], b[1] - ROUTE[i][1]));
const total = lens.reduce((a, b) => a + b);
const WAIT0 = 5, WAIT1 = 6, DUR = WAIT0 + total / (WALK * PPM) + WAIT1;
function at(t) {
    let d = Math.max(0, t - WAIT0) * WALK * PPM;
    for (let i = 0; i < lens.length; i++) {
        if (d <= lens[i]) { const f = d / lens[i]; return [ROUTE[i][0] + f * (ROUTE[i + 1][0] - ROUTE[i][0]), ROUTE[i][1] + f * (ROUTE[i + 1][1] - ROUTE[i][1])]; }
        d -= lens[i];
    }
    return ROUTE.at(-1);
}
let seed = 1;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

const all = [], jumps = [], firstFix = [];
for (let s = 1; s <= seeds; s++) {
    seed = s * 7919;
    const cfg = { model: { txPower: TX, pathLossExponent: N, pxPerMeter: PPM, ...over }, nodes: layout };
    // like the phone: route from where the dot is now to 105, re-cut as it moves
    let est = null;
    const remaining = () => {
        if (!est) return ROUTE;
        let best = { d: Infinity, i: 0, q: ROUTE[0] };
        for (let i = 1; i < ROUTE.length; i++) {
            const [ax, ay] = ROUTE[i - 1], [bx, by] = ROUTE[i];
            const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
            const t = Math.max(0, Math.min(1, ((est[0] - ax) * dx + (est[1] - ay) * dy) / L2));
            const q = [ax + t * dx, ay + t * dy], d = Math.hypot(est[0] - q[0], est[1] - q[1]);
            if (d < best.d) best = { d, i, q };
        }
        return [best.q, ...ROUTE.slice(best.i)];
    };
    const tr = createTracker(() => cfg, { graphs: { 1: graph }, getRoute: () => (process.env.NOROUTE ? null : remaining()) });
    const t0 = 1e12;
    let prev = null, got = false;
    for (let t = 0; t <= DUR; t += 0.05) {
        const now = t0 + t * 1000;
        // each node reports ~RATE times a second (phase-shifted), heard 'inputLag' seconds late
        layout.forEach((nd, k) => {
            if (Math.floor((t + k * 0.13) * RATE) !== Math.floor((t + k * 0.13 - 0.05) * RATE)) {
                const p = at(Math.max(0, t - INPUT_LAG));
                const d = Math.max(Math.hypot(p[0] - nd.x, p[1] - nd.y) / PPM, 0.5);
                const rssi = Math.round(TX - 10 * N * Math.log10(d) + NOISE * gauss());
                if (rssi > -95) tr.addReading(nd.id, "T", rssi, now);
                else tr.markNodeSeen(nd.id, now);
            }
        });
        if (Math.round(t * 20) % 10 === 0) { // snapshot every 0.5 s
            const tag = tr.snapshot(now).tags.find((g) => g.id === "T");
            if (tag && tag.x !== null) {
                if (!got) { firstFix.push(t); got = true; }
                const p = at(t);
                all.push(Math.hypot(tag.x - p[0], tag.y - p[1]) / PPM);
                if (prev) jumps.push(Math.hypot(tag.x - prev[0], tag.y - prev[1]) / PPM);
                prev = [tag.x, tag.y];
                est = prev;
            }
        }
    }
}
all.sort((a, b) => a - b); jumps.sort((a, b) => a - b);
const mean = all.reduce((a, b) => a + b, 0) / all.length;
console.log(JSON.stringify({ ...JSON.parse(process.argv[2] ?? "{}"), mean: +mean.toFixed(2), p50: +all[all.length >> 1].toFixed(2),
    p90: +all[Math.floor(all.length * 0.9)].toFixed(2), maxJump: +jumps.at(-1).toFixed(1), jump99: +jumps[Math.floor(jumps.length * 0.99)].toFixed(1), jumps3m: jumps.filter((j) => j > 3).length, firstFix: +(firstFix.reduce((a, b) => a + b, 0) / firstFix.length).toFixed(1) }));
