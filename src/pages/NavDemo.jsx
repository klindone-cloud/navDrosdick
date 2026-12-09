import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CircleMarker, Polyline, Tooltip, useMap } from "react-leaflet";
import L from "leaflet";

import NavBar from "../components/NavBar";
import FloorMap, { toLatLng } from "../components/FloorMap";
import LiveTrackingLayer from "../components/LiveTrackingLayer";
import { findRoom } from "../data/building";
import { directions, doorFor, route, snapToGraph } from "../data/routing";
import { useBuilding, useRouteGraph } from "../data/useBuilding";
import useLiveTracking from "../live/useLiveTracking";
import { api, getMyTag, identifyPhone } from "../live/tracker";

import "../css/nav.css";
import "../css/demo.css";

// Final demo: the first-floor map with only the restroom highlighted.
// Tap it and the route runs from wherever the phone is tracked.
const RESTROOM = "182";
const PULSE_MS = 2600;
const PATH_LOSS_DB = 27; // dB per tenfold distance, indoors (10 x exponent 2.7)

function pointAlong(points, t) {
    const lens = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
    let s = t * lens.reduce((a, b) => a + b, 0);
    for (let i = 0; i < lens.length; i++) {
        if (s <= lens[i]) {
            const f = lens[i] ? s / lens[i] : 0;
            return { x: points[i][0] + (points[i + 1][0] - points[i][0]) * f, y: points[i][1] + (points[i + 1][1] - points[i][1]) * f };
        }
        s -= lens[i];
    }
    const last = points.at(-1);
    return { x: last[0], y: last[1] };
}

// Smoothing (display only; the zone decision is unchanged). The tracker says
// which zone you're in; the louder of the two neighbouring scanners says which
// way you're leaning. Their RSSI difference gives the distance ratio
// (log-distance model), so the dot slides along the hallway from the zone's
// spot up to the halfway point toward that neighbour.
function smoothPosition(graph, nodes, me, anchor) {
    if (!graph || !anchor || !me?.zone || !me.heardBy?.length) return anchor;
    const order = nodes.filter((n) => n.placed && n.floor === 1)
        .map((n, i) => ({ ...n, k: Number.isFinite(n.order) ? n.order : i })).sort((a, b) => a.k - b.k);
    const i = order.findIndex((n) => n.id === me.zone);
    const rssiOf = (id) => me.heardBy.find((h) => h.node === id)?.rssi ?? null;
    const own = rssiOf(me.zone);
    if (i < 0 || own === null) return anchor;
    const nb = [order[i - 1], order[i + 1]].filter(Boolean)
        .map((n) => ({ n, r: rssiOf(n.id) })).filter((c) => c.r !== null).sort((a, b) => b.r - a.r)[0];
    if (!nb) return anchor;
    const ratio = Math.pow(10, (own - nb.r) / PATH_LOSS_DB); // distance to neighbour / distance to own
    const t = Math.min(0.5, 1 / (1 + ratio));
    const path = route(graph, anchor, { name: "", roomNumber: "", center: [nb.n.x, nb.n.y] })?.points;
    return path?.length > 1 ? pointAlong(path, t) : anchor;
}

// moves the dot along the hallway between zone spots instead of through walls
function useHallwayGlide(graph, target) {
    const shown = useRef(null);
    const [, setFrame] = useState(0);
    const key = target ? `${Math.round(target.x)},${Math.round(target.y)}` : "";
    useEffect(() => {
        if (!target) { shown.current = null; return; }
        const from = shown.current;
        if (!from || !graph) { shown.current = { ...target }; setFrame((n) => n + 1); return; }
        const r = route(graph, from, { name: "", roomNumber: "", center: [target.x, target.y] });
        const pts = r?.points?.length ? r.points : [[from.x, from.y], [target.x, target.y]];
        const lens = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
        const total = lens.reduce((a, b) => a + b, 0);
        if (!total) { shown.current = { ...target }; return; }
        const dur = Math.min(2000, Math.max(450, total * 4));
        const t0 = performance.now();
        let raf;
        const step = () => {
            const f = Math.min(1, (performance.now() - t0) / dur);
            let s = (f < 0.5 ? 2 * f * f : 1 - 2 * (1 - f) * (1 - f)) * total;
            let i = 0;
            while (i < lens.length - 1 && s > lens[i]) { s -= lens[i]; i++; }
            const g = lens[i] ? Math.min(1, s / lens[i]) : 1;
            shown.current = { x: pts[i][0] + (pts[i + 1][0] - pts[i][0]) * g, y: pts[i][1] + (pts[i + 1][1] - pts[i][1]) * g };
            setFrame((n) => n + 1);
            if (f < 1) raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        return () => cancelAnimationFrame(raf);
    }, [key, graph]); // eslint-disable-line react-hooks/exhaustive-deps
    return shown.current;
}

// a light pulse that runs along the route toward the door
function RoutePulse({ floor, points }) {
    const [t, setT] = useState(0);
    useEffect(() => {
        let raf, last = 0;
        const loop = (now) => {
            if (now - last > 33) { last = now; setT(now); }
            raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, []);
    const lens = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
    const total = lens.reduce((a, b) => a + b, 0);
    if (!total) return null;
    let s = ((t % PULSE_MS) / PULSE_MS) * total;
    let p = points[0];
    for (let i = 0; i < lens.length; i++) {
        if (s <= lens[i]) {
            const f = lens[i] ? s / lens[i] : 0;
            p = [points[i][0] + (points[i + 1][0] - points[i][0]) * f, points[i][1] + (points[i + 1][1] - points[i][1]) * f];
            break;
        }
        s -= lens[i];
    }
    return <CircleMarker center={toLatLng(floor, p[0], p[1])} radius={6} interactive={false}
                         pathOptions={{ color: "#bfdbfe", weight: 3, fillColor: "#fff", fillOpacity: 1 }} />;
}

// frames the walk from the entrance to the restroom (once per area)
function FitArea({ floor, points }) {
    const map = useMap();
    const key = points?.length ? `${points[0]}|${points.at(-1)}` : "";
    useEffect(() => {
        if (!points?.length) return;
        map.fitBounds(L.latLngBounds(points.map(([x, y]) => toLatLng(floor, x, y))), { padding: [40, 40], maxZoom: 0 });
    }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
}

export default function NavDemo() {
    const { data } = useBuilding();
    const live = useLiveTracking();
    const graph = useRouteGraph(1);
    const [params] = useSearchParams();
    const [active, setActive] = useState(params.has("go"));
    const [myTag, setMyTagState] = useState(getMyTag);

    useEffect(() => {
        identifyPhone().then((tag) => { if (tag) setMyTagState(tag); });
    }, []);

    const floor = data?.floors.find((f) => f.level === 1) ?? null;
    const restroom = useMemo(() => findRoom(data?.rooms ?? [], params.get("to") || RESTROOM), [data, params]);

    const me = live.tags.find((t) => t.id === myTag && t.x !== null) ?? null;
    const pxPerMeter = live.model?.pxPerMeter ?? 13;
    const meSnapped = useMemo(() => {
        if (!me || !graph || me.floor !== 1) return null;
        const s = snapToGraph(graph, me.x, me.y);
        return s ? { x: s.x, y: s.y } : null;
    }, [me?.x, me?.y, me?.floor, graph]); // eslint-disable-line react-hooks/exhaustive-deps
    const meSmooth = useMemo(() => smoothPosition(graph, live.nodes, me, meSnapped),
        [graph, live.nodes, me, meSnapped]);
    const meShown = useHallwayGlide(graph, meSmooth);
    const start = meSmooth ?? graph?.start ?? null;

    const nav = useMemo(() => {
        if (!active || !restroom || !graph || !start) return null;
        const r = route(graph, start, restroom);
        if (!r) return null;
        const meters = r.lengthPx / pxPerMeter;
        return { ...r, meters, steps: directions(r.points, pxPerMeter, restroom.name) };
    }, [active, restroom, graph, start?.x, start?.y, pxPerMeter]); // eslint-disable-line react-hooks/exhaustive-deps

    // arrived = in the zone whose scanner is closest to the door (or within 3 m)
    const destZone = useMemo(() => {
        if (!restroom || !graph) return null;
        const door = doorFor(graph, restroom);
        const placed = live.nodes.filter((n) => n.placed && n.floor === 1)
            .sort((a, b) => Math.hypot(a.x - door.x, a.y - door.y) - Math.hypot(b.x - door.x, b.y - door.y));
        return placed[0]?.id ?? null;
    }, [restroom, graph, live.nodes.map((n) => n.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps
    const arrived = Boolean(nav && me && (nav.meters <= 3 || (me.zone && me.zone === destZone)));

    // tell the Pi we're navigating: /live shows the route and the lights follow
    const routeRef = useRef(null);
    routeRef.current = nav?.points ?? null;
    useEffect(() => {
        if (!active || !myTag || live.status !== "live" || !restroom) return;
        const body = { tag: myTag, room: restroom.id, roomName: restroom.name, roomNumber: restroom.roomNumber };
        const send = () => api("nav", { method: "POST", body: { ...body, route: routeRef.current } }).catch(() => {});
        send();
        const timer = setInterval(send, 3000);
        return () => {
            clearInterval(timer);
            api("nav", { method: "POST", body: { tag: myTag, room: null } }).catch(() => {});
        };
    }, [active, myTag, restroom?.id, live.status === "live"]); // eslint-disable-line react-hooks/exhaustive-deps

    if (!floor || !restroom) return <><NavBar /><p className="demo-msg">Loading map…</p></>;

    const next = nav?.steps[0];
    const shown = { ...restroom, name: "Restroom", roomNumber: "" }; // both restrooms are right there
    const door = graph ? doorFor(graph, restroom) : null;
    const area = graph?.start && door ? [[graph.start.x, graph.start.y], [door.x, door.y], ...restroom.polygon] : null;
    return (
        <>
            <NavBar />
            <main className="demo-page">
                <div className={`demo-banner ${arrived ? "arrived" : ""}`}>
                    {!active ? "Tap the restroom to get directions"
                        : arrived ? "You've arrived at the restroom"
                        : nav ? <><b>{next && next.meters > 0 ? `In ${next.meters} m, ` : ""}{next?.text.replace(restroom.name, "the restroom")}</b>
                                  <span>{Math.max(1, Math.round(nav.meters))} m</span></>
                        : "Finding your route..."}
                    {active && <button type="button" onClick={() => setActive(false)}>End</button>}
                </div>
                <div className="demo-map-wrap">
                    <FloorMap floor={floor} rooms={[shown]} selectedRoomId={restroom.id} roomClassName="demo-room"
                              onRoomClick={() => setActive(true)} className="indoor-map demo-map">
                        <FitArea floor={floor} points={area} />
                        {!active && (
                            <CircleMarker center={toLatLng(floor, Math.min(...restroom.polygon.map((p) => p[0])) + (Math.max(...restroom.polygon.map((p) => p[0])) - Math.min(...restroom.polygon.map((p) => p[0]))) / 2,
                                                           Math.min(...restroom.polygon.map((p) => p[1])))}
                                          radius={1} opacity={0} interactive={false}>
                                <Tooltip permanent direction="top" offset={[0, -6]} className="demo-label">Restroom</Tooltip>
                            </CircleMarker>
                        )}
                        {nav && (
                            <>
                                <Polyline positions={nav.points.map(([x, y]) => toLatLng(floor, x, y))}
                                          pathOptions={{ color: "#fff", weight: 10, opacity: 0.9 }} interactive={false} />
                                <Polyline positions={nav.points.map(([x, y]) => toLatLng(floor, x, y))}
                                          pathOptions={{ color: "#2563eb", weight: 6, className: "nv-route" }} interactive={false} />
                                {!arrived && <RoutePulse floor={floor} points={nav.points} />}
                            </>
                        )}
                        <LiveTrackingLayer live={{ ...live, tags: me ? [me] : [] }} floor={floor} showNodes={false}
                                           glideMs={1} meTag={myTag} positions={me && meShown ? { [me.id]: meShown } : undefined} />
                    </FloorMap>
                </div>
            </main>
        </>
    );
}
