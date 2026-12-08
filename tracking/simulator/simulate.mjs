// Pretends to be scanners + a walking tag so the whole pipeline can be tested
// without hardware. Registers 4 fake scanners (SIM1-SIM4) along the demo
// route, walks a fake tag "NAVTAG-SIM" through the floor 1 hallways, and POSTs
// noisy RSSI exactly like the firmware does.
//
//   node tracking/simulator/simulate.mjs                  (server on localhost:8080)
//   node tracking/simulator/simulate.mjs http://10.42.0.1 (server on the Pi)
//   node tracking/simulator/simulate.mjs --cleanup        (remove the SIM scanners)

const args = process.argv.slice(2);
const SERVER = (args.find((a) => a.startsWith("http")) ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const ADMIN = { "Content-Type": "application/json", "X-Admin-Key": process.env.ADMIN_KEY ?? "" };

const NODES = [
    { id: "SIM1", name: "Sim: entrance", x: 330, y: 745 },
    { id: "SIM2", name: "Sim: atrium", x: 530, y: 597 },
    { id: "SIM3", name: "Sim: elevators", x: 780, y: 597 },
    { id: "SIM4", name: "Sim: east hall", x: 1050, y: 597 },
];

const RANGE_M = 30;   // scanners don't hear a tag farther than this
const NOISE_DB = 3;   // indoor RSSI jitter

// entrance -> atrium -> east hall -> back
const ROUTE = [
    [318, 835], [330, 745], [385, 690], [385, 597], [530, 597], [640, 597],
    [780, 597], [900, 597], [1050, 597], [1150, 597], [780, 597], [530, 597], [385, 597], [385, 690], [330, 745],
];

if (args.includes("--cleanup")) {
    for (const n of NODES) await fetch(`${SERVER}/api/nodes/${n.id}`, { method: "DELETE", headers: ADMIN });
    console.log("removed SIM scanners");
    process.exit(0);
}

const model = { txPower: -59, pathLossExponent: 2.5, pxPerMeter: 13, ...(await (await fetch(`${SERVER}/api/nodes`)).json()).model };
const WALK_SPEED = 1.3 * model.pxPerMeter; // px per second (normal walking pace)

for (const n of NODES) {
    const res = await fetch(`${SERVER}/api/nodes/${n.id}`, {
        method: "POST", headers: ADMIN, body: JSON.stringify({ name: n.name, x: n.x, y: n.y, floor: 1 }),
    });
    if (!res.ok) throw new Error(`could not register ${n.id}: ${await res.text()}`);
}

function gauss() {
    return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

const segs = ROUTE.slice(1).map((p, i) => ({ a: ROUTE[i], b: p, len: Math.hypot(p[0] - ROUTE[i][0], p[1] - ROUTE[i][1]) }));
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
    await Promise.all(NODES.map(async (node) => {
        const meters = Math.max(Math.hypot(node.x - x, node.y - y) / model.pxPerMeter, 0.3);
        const readings = [];
        if (meters <= RANGE_M) {
            const rssi = model.txPower - 10 * model.pathLossExponent * Math.log10(meters) + gauss() * NOISE_DB;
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

console.log(`Simulating ${NODES.length} scanners + 1 walking tag -> ${SERVER}  (--cleanup removes them after)`);
setInterval(tick, 1000);
tick();
