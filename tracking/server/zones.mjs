// Zone tracking (final-demo Goal 1): every placed scanner is a zone, and a
// phone is in the zone whose scanner hears it loudest.
//
//   - each scanner's RSSI is averaged over the last `zoneWindowMs`
//   - the loudest scanner becomes a candidate once it beats the current zone
//     by `zoneHystDb`, and wins once it has stayed ahead for `zoneDwellMs`
//     (stops the dot flickering at a boundary)
//   - if the current zone's scanner stops hearing the phone for
//     `zoneLostMs`, the loudest scanner wins straight away
//
// The dot is drawn at the scanner's spot (the zone anchor). Every zone change
// is time-stamped into `changes` so /test can measure update times.
// Same interface as positioning.mjs, so server.mjs can switch between them.

export const ZONE_DEFAULTS = { zoneWindowMs: 1000, zoneHystDb: 3, zoneDwellMs: 300, zoneLostMs: 2500, zoneSkipFactor: 3 };
// zones are in walking order (nodes.json order, or each node's "order"); jumping
// over a zone (1 -> 3) needs zoneSkipFactor times the dwell, since nobody
// teleports past a whole zone in under a second
const KEEP_MS = 5000;        // raw samples kept per tag/node
const TAG_TTL_MS = 10000;    // forget a tag nobody has heard for this long
const SAMPLE_KEEP_MS = 30000;
const FLOOR_DBM = -100;      // "didn't hear it" counts as this

export function createZoneTracker(getConfig) {
    const tags = new Map();       // tagId -> {perNode: Map(nodeId -> [{t, rssi}]), zone, since, cand, candSince, last}
    const nodeLastSeen = new Map();
    const samples = new Map();
    const changes = [];           // {t, tag, from, to}

    const model = () => ({ ...ZONE_DEFAULTS, ...(getConfig().model ?? {}) });
    const nodeById = (id) => getConfig().nodes.find((n) => n.id === id);
    const isPlaced = (n) => n && Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.floor);

    function zoneOrder() {
        const placed = getConfig().nodes.filter(isPlaced);
        const sorted = placed.map((n, i) => ({ id: n.id, k: Number.isFinite(n.order) ? n.order : i })).sort((a, b) => a.k - b.k);
        return new Map(sorted.map((n, i) => [n.id, i]));
    }

    function scores(st, now, m) {
        const out = [];
        for (const [nodeId, list] of st.perNode) {
            const node = nodeById(nodeId);
            if (!isPlaced(node)) continue;
            const recent = list.filter((s) => now - s.t <= m.zoneWindowMs).map((s) => s.rssi);
            if (!recent.length) continue;
            // mean of the stronger half: one deep fade shouldn't flip the zone
            recent.sort((a, b) => b - a);
            const top = recent.slice(0, Math.max(1, Math.ceil(recent.length / 2)));
            out.push({ node, rssi: top.reduce((a, b) => a + b, 0) / top.length, n: recent.length,
                       lastT: list[list.length - 1].t });
        }
        return out.sort((a, b) => b.rssi - a.rssi);
    }

    function decide(tagId, st, now) {
        const m = model();
        const sc = scores(st, now, m);
        st.scores = sc;
        if (!sc.length) return;
        const best = sc[0];
        const setZone = (id) => {
            if (st.zone === id) return;
            changes.push({ t: now, tag: tagId, from: st.zone, to: id });
            if (changes.length > 5000) changes.splice(0, 1000);
            st.zone = id;
            st.since = now;
            st.cand = null;
        };
        if (!st.zone) return setZone(best.node.id);
        const cur = sc.find((s) => s.node.id === st.zone);
        if (!cur || now - cur.lastT > m.zoneLostMs) return setZone(best.node.id);
        if (best.node.id === st.zone || best.rssi < cur.rssi + m.zoneHystDb) {
            st.cand = null;
            return;
        }
        if (st.cand !== best.node.id) {
            st.cand = best.node.id;
            st.candSince = now;
        }
        const order = zoneOrder();
        const gap = Math.abs((order.get(best.node.id) ?? 0) - (order.get(st.zone) ?? 0));
        const dwell = gap > 1 ? m.zoneDwellMs * m.zoneSkipFactor : m.zoneDwellMs;
        if (now - st.candSince >= dwell) setZone(best.node.id);
    }

    function addReading(nodeId, tagId, rssi, now = Date.now()) {
        nodeLastSeen.set(nodeId, now);
        if (!tagId || !Number.isFinite(rssi)) return;
        let st = tags.get(tagId);
        if (!st) tags.set(tagId, (st = { perNode: new Map(), zone: null, since: 0, cand: null, candSince: 0, last: now }));
        st.last = now;
        const list = st.perNode.get(nodeId) ?? [];
        list.push({ t: now, rssi });
        while (list.length && now - list[0].t > KEEP_MS) list.shift();
        st.perNode.set(nodeId, list);
        addSample(tagId, nodeId, rssi, now);
        decide(tagId, st, now);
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

    function getSamples(tagId, nodeId, seconds = 8, now = Date.now()) {
        const list = samples.get(`${tagId}|${nodeId}`) ?? [];
        return list.filter((s) => now - s.t <= seconds * 1000).map((s) => s.rssi);
    }

    function rssiToMeters() {
        return null; // zones don't estimate distance
    }

    function zoneOf(tagId) {
        return tags.get(tagId)?.zone ?? null;
    }

    function snapshot(now = Date.now()) {
        const out = [];
        for (const [tagId, st] of tags) {
            if (now - st.last > TAG_TTL_MS) {
                tags.delete(tagId);
                continue;
            }
            decide(tagId, st, now); // lets a lost zone time out with no new readings
            const node = st.zone ? nodeById(st.zone) : null;
            const heardBy = (st.scores ?? []).map((s) => ({ node: s.node.id, rssi: Math.round(s.rssi), n: s.n, meters: null }));
            out.push({
                id: tagId,
                x: isPlaced(node) ? node.x : null,
                y: isPlaced(node) ? node.y : null,
                floor: isPlaced(node) ? node.floor : null,
                zone: st.zone,
                zoneName: node?.name ?? null,
                zoneSince: st.since,
                nearestNode: st.zone,
                nodesUsed: heardBy.length,
                accuracyM: 4,
                heardBy,
            });
        }
        const cfg = getConfig();
        return {
            t: now,
            model: model(),
            tags: out,
            nodes: cfg.nodes.map((node) => ({
                ...node,
                placed: isPlaced(node),
                online: now - (nodeLastSeen.get(node.id) ?? 0) < 10000,
            })),
        };
    }

    function forgetNode(nodeId) {
        nodeLastSeen.delete(nodeId);
        for (const st of tags.values()) st.perNode.delete(nodeId);
    }

    return { addReading, addSample, markNodeSeen, snapshot, getSamples, forgetNode, rssiToMeters, zoneOf, changes };
}
