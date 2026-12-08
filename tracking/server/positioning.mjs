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
const RSSI_SMOOTHING = 0.35; // EMA weight of a new RSSI sample
const POS_SMOOTHING = 0.45;  // EMA weight of a new position
const MAX_NODES_USED = 4;
const SAMPLE_KEEP_MS = 30000; // raw samples kept for calibration

// rssiSmoothing / posSmoothing: weight of each new sample (1 = no smoothing);
// both tunable live through POST /api/model (the test rig does this)
export const DEFAULT_MODEL = {
    txPower: -59, pathLossExponent: 2.5, pxPerMeter: 13,
    rssiSmoothing: RSSI_SMOOTHING, posSmoothing: POS_SMOOTHING, maxNodes: MAX_NODES_USED,
    maxSpeed: 2.5, // m/s: a fix that would need faster walking is only followed this fast
};
const MIN_NODES_FIRST_FIX = 3; // don't place a new tag until this many nodes hear it
const POS_STEP_MS = 500;       // posSmoothing is the weight per 500 ms, however often we're asked

export function createTracker(getConfig) {
    const nodeLastSeen = new Map(); // nodeId -> ms
    const readings = new Map();     // tagId -> Map(nodeId -> {rssi, raw, t})
    const positions = new Map();    // tagId -> {x, y, floor}
    const samples = new Map();      // `${tag}|${node}` -> [{t, rssi}]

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
