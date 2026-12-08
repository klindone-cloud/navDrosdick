// Turns RSSI readings from the ESP32 scanners into a position on the map.
//
// Each scanner reports how strongly it hears a tag (RSSI, in dBm). We smooth
// those numbers and convert them to a distance with the log-distance path-loss
// model:   rssi = txPower - 10 * n * log10(meters)
// (txPower = RSSI at 1 m, n = how fast the signal fades; both calibrated from
// /setup on a phone). Then:
//   1 scanner  -> the tag is "about d metres from that scanner"
//   2+         -> least-squares trilateration, started from a weighted centroid
// Indoors RSSI is noisy, so expect "which part of the hallway / which room"
// accuracy, not centimetres. The website snaps the result onto the hallways.

const READING_TTL_MS = 4000; // ignore a scanner's reading if older than this
const TAG_TTL_MS = 10000;    // forget a tag nobody has heard for this long
const RSSI_SMOOTHING = 0.6;  // EMA weight of a new RSSI sample
const POS_SMOOTHING = 0.45;  // EMA weight of a new position
const MAX_NODES_USED = 4;
const SAMPLE_KEEP_MS = 30000; // raw samples kept for calibration

// rssiSmoothing / posSmoothing: weight of each new sample (1 = no smoothing);
// both tunable live through POST /api/model (the test rig does this)
export const DEFAULT_MODEL = {
    txPower: -59, pathLossExponent: 2.5, pxPerMeter: 13,
    rssiSmoothing: RSSI_SMOOTHING, posSmoothing: POS_SMOOTHING, maxNodes: MAX_NODES_USED,
    maxSpeed: 2.5, // m/s: a fix that would need faster walking is only followed this fast
    // hallway filter (floors with a routes-floorN.json): 1 = on, 0 = free trilateration
    hallways: 1,
    rssiSigma: 6,   // dB: how far a smoothed reading may stray from the path-loss model
    walkSpeed: 1.6, // m/s: how far someone can get between updates
    momentum: 1,    // 0..1: how much the filter expects someone to keep walking the way they were
    switchRatio: 2, // a new most-likely spot >4 m away must be this much more likely to move the dot (1 = off)
    routePrior: 1,  // 0..1: while someone follows directions, how much to favour the route shown to them
    velMemory: 2.5, // s: how long the filter remembers walking speed/direction
    avgRadius: 10,  // m: the answer is the probability-weighted average within this of the most likely spot
};
const MIN_NODES_FIRST_FIX = 3; // don't place a new tag until this many nodes hear it
const POS_STEP_MS = 500;       // posSmoothing is the weight per 500 ms, however often we're asked

// ---------- hallway filter ----------
// People walk along hallways, and scanners in a hallway sit almost on a line, so
// plain trilateration can't tell which side of that line someone is on (it often
// picks the mirror image, off the building). Instead keep a probability for every
// point along the hallways (every half metre), move it at walking speed each
// update, and weigh it by how well each scanner's RSSI fits that point. The
// answer is always on a hallway, and one or two scanners are already enough.
const GRID_STEP_M = 0.5;
const NEIGHBOUR_M = 5;           // furthest anyone moves between two updates (dt capped below)
const MAX_DT_S = 1;
const HEARD_FLOOR_DBM = -92;     // weaker than this, a scanner usually doesn't hear the tag at all
const FIX_SPREAD_M = 6;          // show a new tag once its position is this certain
const STICK_M = 4;               // a new most-likely spot further than this away must be
                                 // model.switchRatio times more likely before the dot moves there
const ROUTE_NEAR_M = 2.5;        // grid points this close to the route being followed count as on it
const OFF_ROUTE_FACTOR = 0.4;    // per 0.5 s, at routePrior 1: off-route spots lose this share of weight
const FIRST_FIX_UPDATES = 4;     // and not before this many updates (the first readings are the noisiest)

function buildGrid(graph, ppm) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const step = GRID_STEP_M * ppm;
    const pts = [];
    const near = (x, y) => pts.some((p) => Math.hypot(p.x - x, p.y - y) < step * 0.5);
    for (const [a, b] of graph.edges) {
        const A = byId.get(a), B = byId.get(b);
        if (!A || !B) continue;
        const n = Math.max(1, Math.ceil(Math.hypot(B.x - A.x, B.y - A.y) / step));
        for (let i = 0; i <= n; i++) {
            const x = A.x + ((B.x - A.x) * i) / n, y = A.y + ((B.y - A.y) * i) / n;
            if (!near(x, y)) pts.push({ x, y });
        }
    }
    const reach = NEIGHBOUR_M * ppm;
    const nbIdx = [], nbDist = [];
    for (const p of pts) {
        const idx = [], dist = [];
        pts.forEach((q, j) => {
            const d = Math.hypot(q.x - p.x, q.y - p.y);
            if (d <= reach) { idx.push(j); dist.push(d / ppm); }
        });
        nbIdx.push(Int32Array.from(idx));
        nbDist.push(Float64Array.from(dist));
    }
    return { pts, nbIdx, nbDist, ppm };
}

// distance from p to the polyline pts ([[x, y], ...])
function distToPolyline(p, pts) {
    let best = Infinity;
    for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / L2));
        best = Math.min(best, Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy)));
    }
    return best;
}

// getRoute(tagId) -> [[x, y], ...] the route a phone is showing for this tag, or null
export function createTracker(getConfig, { graphs = {}, getRoute = () => null } = {}) {
    const nodeLastSeen = new Map(); // nodeId -> ms
    const readings = new Map();     // tagId -> Map(nodeId -> {rssi, raw, t})
    const positions = new Map();    // tagId -> {x, y, floor}
    const samples = new Map();      // `${tag}|${node}` -> [{t, rssi}]
    const filters = new Map();      // tagId -> {grid, p: Float64Array, t, fixed}
    const grids = new Map();        // floor -> grid (rebuilt when map scale changes)

    function gridFor(floor, ppm) {
        const graph = graphs[floor];
        if (!graph) return null;
        let g = grids.get(floor);
        if (!g || g.ppm !== ppm) grids.set(floor, (g = buildGrid(graph, ppm)));
        return g.pts.length ? g : null;
    }

    // one update of the hallway filter; returns {x, y, spreadM} or null while unsure
    function hallwayFix(tagId, grid, floor, placed, now) {
        const m = model();
        const N = grid.pts.length;
        let st = filters.get(tagId);
        if (!st || st.grid !== grid) {
            st = { grid, p: new Float64Array(N).fill(1 / N), t: now, fixed: false, vx: 0, vy: 0, updates: 0 };
            filters.set(tagId, st);
        }
        const dt = Math.min(Math.max((now - st.t) / 1000, 0), MAX_DT_S);
        const fresh = st.t === now;
        if (dt === 0 && !fresh) return st.last ?? null;
        st.t = now;

        // move: spread each point's probability over where it could walk in dt,
        // centred a little ahead in the direction they've been walking
        let p = st.p;
        if (dt > 0) {
            const sigma = Math.max(0.25, m.walkSpeed * dt);
            const sx = (m.momentum * st.vx * dt) / grid.ppm, sy = (m.momentum * st.vy * dt) / grid.ppm; // metres
            const q = new Float64Array(N);
            for (let i = 0; i < N; i++) {
                if (p[i] < 1e-12) continue;
                const idx = grid.nbIdx[i], dist = grid.nbDist[i];
                const pi = grid.pts[i];
                let wsum = 0;
                const w = new Float64Array(idx.length);
                for (let k = 0; k < idx.length; k++) {
                    const pj = grid.pts[idx[k]];
                    const ex = (pj.x - pi.x) / grid.ppm - sx, ey = (pj.y - pi.y) / grid.ppm - sy;
                    wsum += (w[k] = Math.exp(-(ex * ex + ey * ey) / (2 * sigma * sigma)));
                }
                for (let k = 0; k < idx.length; k++) q[idx[k]] += (p[i] * w[k]) / wsum;
            }
            for (let i = 0; i < N; i++) q[i] += 1e-6 / N; // lets a wrong fix recover
            p = q;
        }

        // weigh: how well does each point explain what every scanner hears (or doesn't)?
        const temper = fresh ? 1 : Math.min(1, dt / 0.5); // same evidence repeats each tick
        const heard = new Map(placed.map((h) => [h.node.id, h.rssi]));
        const onFloor = getConfig().nodes.filter((n) => isPlaced(n) && n.floor === floor &&
                                                        now - (nodeLastSeen.get(n.id) ?? 0) < 10000);
        for (const node of onFloor) {
            const tx = Number.isFinite(node.txPower) ? node.txPower : m.txPower;
            const obs = heard.get(node.id);
            for (let i = 0; i < N; i++) {
                const d = Math.max(Math.hypot(grid.pts[i].x - node.x, grid.pts[i].y - node.y) / grid.ppm, 0.5);
                const pred = tx - 10 * m.pathLossExponent * Math.log10(d);
                let like;
                if (obs !== undefined) {
                    const z = (obs - pred) / m.rssiSigma;
                    like = Math.exp(-0.5 * z * z);
                } else {
                    // not heard: likely far away, but scanners miss adverts too
                    like = 0.3 + 0.7 / (1 + Math.exp((pred - HEARD_FLOOR_DBM) / 3));
                }
                p[i] *= Math.pow(like, temper);
            }
        }
        // following directions: they're most likely somewhere on the route they were shown
        const routePts = m.routePrior > 0 ? getRoute(tagId) : null;
        if (routePts && routePts.length >= 2) {
            const key = JSON.stringify(routePts);
            if (st.routeKey !== key) {
                const near = ROUTE_NEAR_M * grid.ppm;
                st.onRoute = grid.pts.map((pt) => distToPolyline(pt, routePts) <= near);
                st.routeKey = key;
            }
            const off = Math.pow(1 - m.routePrior * (1 - OFF_ROUTE_FACTOR), dt > 0 ? dt / 0.5 : 1);
            for (let i = 0; i < N; i++) if (!st.onRoute[i]) p[i] *= off;
        }

        let total = 0;
        for (let i = 0; i < N; i++) total += p[i];
        if (!(total > 0)) p.fill(1 / N);
        else for (let i = 0; i < N; i++) p[i] /= total;
        st.p = p;

        // answer: the most likely spot, averaged with its close neighbours (stays on the hallway)
        let best = 0;
        for (let i = 1; i < N; i++) if (p[i] > p[best]) best = i;
        // hysteresis: when two places are about equally likely, stay with the one
        // we were showing instead of flicking between them
        if (st.last && m.switchRatio > 1) {
            const massNear = (c) => {
                let s = 0;
                const idx = grid.nbIdx[c], dist = grid.nbDist[c];
                for (let k = 0; k < idx.length; k++) if (dist[k] <= 2) s += p[idx[k]];
                return s;
            };
            const from = (c) => Math.hypot(grid.pts[c].x - st.last.x, grid.pts[c].y - st.last.y) / grid.ppm;
            if (from(best) > STICK_M) {
                let near = -1;
                for (let i = 0; i < N; i++) if (from(i) <= STICK_M && (near < 0 || p[i] > p[near])) near = i;
                if (near >= 0 && massNear(best) < m.switchRatio * massNear(near)) best = near;
            }
        }
        // average over everything within avgRadius of that spot: when two nearby places
        // compete (either side of a scanner) the dot sits between them and slides over as
        // one wins, instead of holding one side and then leaping. Then back onto a hallway.
        let x = 0, y = 0, w = 0;
        const bx = grid.pts[best].x, by = grid.pts[best].y, R = m.avgRadius * grid.ppm;
        for (let j = 0; j < N; j++) {
            if (Math.hypot(grid.pts[j].x - bx, grid.pts[j].y - by) > R) continue;
            x += grid.pts[j].x * p[j]; y += grid.pts[j].y * p[j]; w += p[j];
        }
        x /= w; y /= w;
        let snapJ = best, snapD = Infinity;
        for (let j = 0; j < N; j++) {
            const d = Math.hypot(grid.pts[j].x - x, grid.pts[j].y - y);
            if (d < snapD) { snapD = d; snapJ = j; }
        }
        if (snapD > 0.5 * grid.ppm) { x = grid.pts[snapJ].x; y = grid.pts[snapJ].y; }
        let spread = 0;
        for (let i = 0; i < N; i++) spread += p[i] * ((grid.pts[i].x - x) ** 2 + (grid.pts[i].y - y) ** 2);
        const spreadM = Math.sqrt(spread) / grid.ppm;
        st.updates++;
        if (!st.fixed && (spreadM > FIX_SPREAD_M || st.updates < FIRST_FIX_UPDATES)) return (st.last = null);

        // walking velocity (px/s) from recent answers, smoothed over velMemory s, capped at a brisk walk
        if (st.fixed && st.last && dt > 0) {
            const b = 1 - Math.exp(-dt / m.velMemory);
            st.vx += b * ((x - st.last.x) / dt - st.vx);
            st.vy += b * ((y - st.last.y) / dt - st.vy);
            const cap = m.walkSpeed * 1.2 * grid.ppm, sp = Math.hypot(st.vx, st.vy);
            if (sp > cap) { st.vx *= cap / sp; st.vy *= cap / sp; }
        }
        st.fixed = true;
        return (st.last = { x, y, spreadM });
    }

    const model = () => ({ ...DEFAULT_MODEL, ...(getConfig().model ?? {}) });
    const nodeById = (id) => getConfig().nodes.find((n) => n.id === id);
    const isPlaced = (n) => n && Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.floor);

    function rssiToMeters(rssi, node) {
        const m = model();
        const tx = Number.isFinite(node?.txPower) ? node.txPower : m.txPower;
        return Math.pow(10, (tx - rssi) / (10 * m.pathLossExponent));
    }

    function addReading(nodeId, tagId, rssi, now = Date.now()) {
        nodeLastSeen.set(nodeId, now);
        if (!tagId || !Number.isFinite(rssi)) return;

        let perNode = readings.get(tagId);
        if (!perNode) readings.set(tagId, (perNode = new Map()));

        const prev = perNode.get(nodeId);
        const fresh = prev && now - prev.t < READING_TTL_MS;
        const smoothed = fresh ? prev.rssi + model().rssiSmoothing * (rssi - prev.rssi) : rssi;
        perNode.set(nodeId, { rssi: smoothed, raw: rssi, t: now });

        addSample(tagId, nodeId, rssi, now);
    }

    function addSample(tagId, nodeId, rssi, now = Date.now()) {
        const key = `${tagId}|${nodeId}`;
        const list = samples.get(key) ?? [];
        list.push({ t: now, rssi });
        while (list.length && now - list[0].t > SAMPLE_KEEP_MS) list.shift();
        samples.set(key, list);
    }

    function markNodeSeen(nodeId, now = Date.now()) {
        nodeLastSeen.set(nodeId, now);
    }

    // raw RSSI samples for calibration (newest `seconds` worth)
    function getSamples(tagId, nodeId, seconds = 8, now = Date.now()) {
        const list = samples.get(`${tagId}|${nodeId}`) ?? [];
        return list.filter((s) => now - s.t <= seconds * 1000).map((s) => s.rssi);
    }

    // Gauss-Newton on sum w_i (|p - n_i| - r_i)^2, a handful of iterations
    function trilaterate(used, start) {
        let [x, y] = start;
        for (let iter = 0; iter < 15; iter++) {
            let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
            for (const u of used) {
                const dx = x - u.x, dy = y - u.y;
                const dist = Math.max(Math.hypot(dx, dy), 1e-3);
                const res = dist - u.r;
                const jx = dx / dist, jy = dy / dist;
                a11 += u.w * jx * jx; a12 += u.w * jx * jy; a22 += u.w * jy * jy;
                b1 += u.w * jx * res; b2 += u.w * jy * res;
            }
            // tiny damping keeps the 2-scanner (rank-deficient) case stable
            const lambda = 1e-3 * (a11 + a22) + 1e-9;
            a11 += lambda; a22 += lambda;
            const det = a11 * a22 - a12 * a12;
            if (Math.abs(det) < 1e-12) break;
            const sx = (a22 * b1 - a12 * b2) / det;
            const sy = (a11 * b2 - a12 * b1) / det;
            x -= sx; y -= sy;
            if (Math.hypot(sx, sy) < 0.5) break;
        }
        return [x, y];
    }

    function locate(tagId, perNode, now) {
        const m = model();
        const heard = [];
        for (const [nodeId, r] of perNode) {
            if (now - r.t > READING_TTL_MS) continue;
            const node = nodeById(nodeId);
            if (!node) continue;
            heard.push({ node, rssi: r.rssi, meters: rssiToMeters(r.rssi, node) });
        }
        if (heard.length === 0) return null;
        heard.sort((a, b) => b.rssi - a.rssi);

        const heardBy = heard.map((h) => ({
            node: h.node.id,
            rssi: Math.round(h.rssi),
            meters: Math.round(h.meters * 10) / 10,
        }));
        const placed = heard.filter((h) => isPlaced(h.node));
        if (placed.length === 0) {
            // only unplaced scanners hear it: report distances, no map position
            return { id: tagId, x: null, y: null, floor: null, nearestNode: heard[0].node.id,
                     accuracyM: heardBy[0].meters, heardBy };
        }

        // stick to the floor of the strongest placed scanner
        const floor = placed[0].node.floor;

        const grid = m.hallways ? gridFor(floor, m.pxPerMeter) : null;
        if (grid) {
            const onFloor = placed.filter((h) => h.node.floor === floor);
            const fix = hallwayFix(tagId, grid, floor, onFloor, now);
            if (!fix) {
                return { id: tagId, x: null, y: null, floor: null, nearestNode: placed[0].node.id,
                         nodesUsed: onFloor.length, accuracyM: null, heardBy };
            }
            const out = { id: tagId, x: Math.round(fix.x), y: Math.round(fix.y), floor,
                          nearestNode: placed[0].node.id, nodesUsed: onFloor.length,
                          accuracyM: Math.round(fix.spreadM * 10) / 10, heardBy };
            positions.set(tagId, { x: fix.x, y: fix.y, floor, t: now, out });
            return out;
        }

        const used = placed.filter((h) => h.node.floor === floor).slice(0, m.maxNodes)
            .map((h) => {
                const d = Math.max(h.meters, 0.5);
                return { x: h.node.x, y: h.node.y, r: d * m.pxPerMeter, w: 1 / (d * d) };
            });

        let wx = 0, wy = 0, wsum = 0;
        for (const u of used) { wx += u.x * u.w; wy += u.y * u.w; wsum += u.w; }
        let [x, y] = [wx / wsum, wy / wsum];
        if (used.length >= 2) [x, y] = trilaterate(used, [x, y]);

        const prev = positions.get(tagId);
        if (!prev || prev.floor !== floor) {
            // first fix: one or two nodes alone can put someone 30 m off
            const onFloor = getConfig().nodes.filter((n) => isPlaced(n) && n.floor === floor).length;
            if (used.length < Math.min(MIN_NODES_FIRST_FIX, onFloor)) {
                return { id: tagId, x: null, y: null, floor: null, nearestNode: placed[0].node.id,
                         nodesUsed: used.length, accuracyM: null, heardBy };
            }
        } else {
            const dt = Math.min(now - prev.t, 2000);
            if (dt <= 0) return { ...prev.out, heardBy };
            const a = 1 - Math.pow(1 - m.posSmoothing, dt / POS_STEP_MS);
            let dx = a * (x - prev.x), dy = a * (y - prev.y);
            const maxStep = m.maxSpeed * m.pxPerMeter * (dt / 1000);
            const step = Math.hypot(dx, dy);
            if (step > maxStep) { dx *= maxStep / step; dy *= maxStep / step; }
            x = prev.x + dx;
            y = prev.y + dy;
        }

        const out = {
            id: tagId,
            x: Math.round(x),
            y: Math.round(y),
            floor,
            nearestNode: placed[0].node.id,
            nodesUsed: used.length,
            accuracyM: Math.round(placed[0].meters * 10) / 10,
            heardBy,
        };
        positions.set(tagId, { x, y, floor, t: now, out });
        return out;
    }

    function snapshot(now = Date.now()) {
        const tags = [];
        for (const [tagId, perNode] of readings) {
            const newest = Math.max(...[...perNode.values()].map((r) => r.t));
            if (now - newest > TAG_TTL_MS) {
                readings.delete(tagId);
                positions.delete(tagId);
                filters.delete(tagId);
                continue;
            }
            const pos = locate(tagId, perNode, now);
            if (pos) tags.push(pos);
        }
        const cfg = getConfig();
        return {
            t: now,
            model: model(),
            tags,
            nodes: cfg.nodes.map((node) => ({
                ...node,
                placed: isPlaced(node),
                online: now - (nodeLastSeen.get(node.id) ?? 0) < 10000,
            })),
        };
    }

    function forgetNode(nodeId) {
        nodeLastSeen.delete(nodeId);
        for (const perNode of readings.values()) perNode.delete(nodeId);
    }

    return { addReading, addSample, markNodeSeen, snapshot, getSamples, forgetNode, rssiToMeters };
}
