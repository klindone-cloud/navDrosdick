// Turns RSSI readings from the ESP32 scanners into a position on the map.
//
// Each scanner reports how strongly it hears a tag (RSSI, in dBm). We smooth
// those numbers, convert them to a rough distance with the log-distance path
// loss model, then take a weighted average of the closest scanners' positions.
// Indoors RSSI is noisy, so expect "which area / which room" accuracy, not
// centimetres.

const READING_TTL_MS = 4000; // ignore a scanner's reading if older than this
const TAG_TTL_MS = 10000;    // forget a tag nobody has heard for this long
const RSSI_SMOOTHING = 0.35; // EMA weight of a new RSSI sample
const POS_SMOOTHING = 0.45;  // EMA weight of a new position
const MAX_NODES_USED = 3;

export function createTracker(config) {
    const nodes = new Map(config.nodes.map((n) => [n.id, n]));
    const txPower = config.model?.txPower ?? -59;
    const n = config.model?.pathLossExponent ?? 2.5;

    const nodeLastSeen = new Map(); // nodeId -> ms
    const readings = new Map();     // tagId -> Map(nodeId -> {rssi, t})
    const positions = new Map();    // tagId -> {x, y, floor}

    function rssiToMeters(rssi) {
        return Math.pow(10, (txPower - rssi) / (10 * n));
    }

    function addReading(nodeId, tagId, rssi, now = Date.now()) {
        if (!nodes.has(nodeId)) return false;
        nodeLastSeen.set(nodeId, now);
        if (!tagId || !Number.isFinite(rssi)) return true; // heartbeat only

        let perNode = readings.get(tagId);
        if (!perNode) readings.set(tagId, (perNode = new Map()));

        const prev = perNode.get(nodeId);
        const fresh = prev && now - prev.t < READING_TTL_MS;
        const smoothed = fresh ? prev.rssi + RSSI_SMOOTHING * (rssi - prev.rssi) : rssi;
        perNode.set(nodeId, { rssi: smoothed, t: now });
        return true;
    }

    function markNodeSeen(nodeId, now = Date.now()) {
        if (!nodes.has(nodeId)) return false;
        nodeLastSeen.set(nodeId, now);
        return true;
    }

    function locate(tagId, perNode, now) {
        const heard = [];
        for (const [nodeId, r] of perNode) {
            if (now - r.t > READING_TTL_MS) continue;
            heard.push({ node: nodes.get(nodeId), rssi: r.rssi });
        }
        if (heard.length === 0) return null;
        heard.sort((a, b) => b.rssi - a.rssi);

        // stick to the floor of the strongest scanner
        const floor = heard[0].node.floor;
        const used = heard.filter((h) => h.node.floor === floor).slice(0, MAX_NODES_USED);

        let wx = 0, wy = 0, wsum = 0;
        for (const h of used) {
            const d = Math.max(rssiToMeters(h.rssi), 0.5);
            const w = 1 / (d * d);
            wx += h.node.x * w;
            wy += h.node.y * w;
            wsum += w;
        }
        let x = wx / wsum, y = wy / wsum;

        const prev = positions.get(tagId);
        if (prev && prev.floor === floor) {
            x = prev.x + POS_SMOOTHING * (x - prev.x);
            y = prev.y + POS_SMOOTHING * (y - prev.y);
        }
        positions.set(tagId, { x, y, floor });

        return {
            id: tagId,
            x: Math.round(x),
            y: Math.round(y),
            floor,
            nearestNode: heard[0].node.id,
            accuracyM: Math.round(rssiToMeters(heard[0].rssi) * 10) / 10,
            heardBy: heard.map((h) => ({ node: h.node.id, rssi: Math.round(h.rssi) })),
        };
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
        return {
            t: now,
            tags,
            nodes: config.nodes.map((node) => ({
                ...node,
                online: now - (nodeLastSeen.get(node.id) ?? 0) < 10000,
            })),
        };
    }

    return { addReading, markNodeSeen, snapshot, hasNode: (id) => nodes.has(id) };
}
