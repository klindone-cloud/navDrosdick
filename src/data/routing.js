// Hallway routing: shortest walk from any point (a live tag position or the
// front entrance) to a room's door, along the graph in
// public/data/routes-floor<level>.json. All coordinates are map pixels, y-down.

const graphCache = new Map();

export async function loadRouteGraph(level) {
    if (graphCache.has(level)) return graphCache.get(level);
    const promise = fetch(`/data/routes-floor${level}.json`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => (json ? buildGraph(json) : null))
        .catch(() => null);
    graphCache.set(level, promise);
    return promise;
}

function buildGraph(json) {
    const nodes = new Map(json.nodes.map((n) => [n.id, { id: n.id, x: n.x, y: n.y }]));
    const edges = json.edges
        .filter(([a, b]) => nodes.has(a) && nodes.has(b))
        .map(([a, b]) => ({ a, b, len: dist(nodes.get(a), nodes.get(b)) }));
    return { floor: json.floor, start: json.start, nodes, edges, doors: json.doors ?? {} };
}

const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);

// closest point on any hallway edge
// Nearest point on a hallway. With `prev` (the last snapped point) a nearby
// hallway wins over a slightly closer one across the building, so a noisy
// fix near a junction doesn't flip the dot between corridors.
const STICKINESS = 0.35;
export function snapToGraph(graph, x, y, prev = null) {
    let best = null;
    graph.edges.forEach((e, i) => {
        const A = graph.nodes.get(e.a), B = graph.nodes.get(e.b);
        const dx = B.x - A.x, dy = B.y - A.y;
        const L2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((x - A.x) * dx + (y - A.y) * dy) / L2));
        const px = A.x + t * dx, py = A.y + t * dy;
        const d = Math.hypot(x - px, y - py);
        const score = d + (prev ? STICKINESS * Math.hypot(px - prev.x, py - prev.y) : 0);
        if (!best || score < best.score) best = { edge: i, t, x: px, y: py, d, score };
    });
    return best;
}

export function doorFor(graph, room) {
    // "Elevator 3" (name + number) first, since several rooms share a name or a bare number
    const d = graph.doors[`${room.name} ${room.roomNumber}`] ?? graph.doors[room.roomNumber] ?? graph.doors[room.name];
    return d ? { x: d.x, y: d.y } : { x: room.center[0], y: room.center[1] };
}

// Dijkstra between two snapped points. Returns {points:[[x,y]...], lengthPx}.
export function route(graph, from, room) {
    const door = doorFor(graph, room);
    const s = snapToGraph(graph, from.x, from.y);
    const g = snapToGraph(graph, door.x, door.y);
    if (!s || !g) return null;

    const adj = new Map();
    const link = (u, v, w) => {
        if (!adj.has(u)) adj.set(u, []);
        if (!adj.has(v)) adj.set(v, []);
        adj.get(u).push([v, w]);
        adj.get(v).push([u, w]);
    };
    graph.edges.forEach((e, i) => {
        if (i !== s.edge && i !== g.edge) link(e.a, e.b, e.len);
    });
    const pos = new Map([...graph.nodes].map(([id, n]) => [id, n]));
    pos.set("@start", { x: s.x, y: s.y });
    pos.set("@goal", { x: g.x, y: g.y });

    // split the edges the two snapped points sit on
    const splits = new Map();
    for (const [key, snap] of [["@start", s], ["@goal", g]]) {
        if (!splits.has(snap.edge)) splits.set(snap.edge, []);
        splits.get(snap.edge).push({ key, t: snap.t });
    }
    for (const [i, pts] of splits) {
        const e = graph.edges[i];
        const chain = [{ key: e.a, t: 0 }, ...pts.sort((p, q) => p.t - q.t), { key: e.b, t: 1 }];
        for (let k = 1; k < chain.length; k++) link(chain[k - 1].key, chain[k].key, (chain[k].t - chain[k - 1].t) * e.len);
    }

    const distTo = new Map([["@start", 0]]);
    const prev = new Map();
    const done = new Set();
    while (true) {
        let u = null, du = Infinity;
        for (const [k, d] of distTo) if (!done.has(k) && d < du) { u = k; du = d; }
        if (u === null || u === "@goal") break;
        done.add(u);
        for (const [v, w] of adj.get(u) ?? []) {
            if (du + w < (distTo.get(v) ?? Infinity)) {
                distTo.set(v, du + w);
                prev.set(v, u);
            }
        }
    }
    if (!distTo.has("@goal")) return null;

    const keys = ["@goal"];
    while (keys[0] !== "@start") keys.unshift(prev.get(keys[0]));
    const points = keys.map((k) => [pos.get(k).x, pos.get(k).y]);
    points.push([door.x, door.y]);
    return { points: dedupe(points), lengthPx: distTo.get("@goal") + Math.hypot(g.x - door.x, g.y - door.y) };
}

function dedupe(points) {
    return points.filter((p, i) => i === 0 || Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]) > 1);
}

// Turn-by-turn from a polyline: [{text, meters}]
export function directions(points, pxPerMeter, destination) {
    // a first leg under 2 m is just the live dot sitting a little past a junction:
    // start from the junction instead of saying "in 1 m, turn left"
    while (points.length > 2 && Math.hypot(points[1][0] - points[0][0], points[1][1] - points[0][1]) < 2 * pxPerMeter) {
        points = points.slice(1);
    }
    const steps = [];
    let run = 0;
    for (let i = 1; i < points.length; i++) {
        const [x0, y0] = points[i - 1], [x1, y1] = points[i];
        run += Math.hypot(x1 - x0, y1 - y0);
        const next = points[i + 1];
        if (!next) break;
        const v1 = [x1 - x0, y1 - y0], v2 = [next[0] - x1, next[1] - y1];
        const cross = v1[0] * v2[1] - v1[1] * v2[0];
        const dot = v1[0] * v2[0] + v1[1] * v2[1];
        const angle = (Math.atan2(cross, dot) * 180) / Math.PI; // y-down: positive = right turn
        if (Math.abs(angle) < 35) continue;
        steps.push({ meters: Math.round(run / pxPerMeter), text: angle > 0 ? "turn right" : "turn left" });
        run = 0;
    }
    steps.push({ meters: Math.round(run / pxPerMeter), text: `arrive at ${destination}` });
    return steps;
}
