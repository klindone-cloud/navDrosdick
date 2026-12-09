import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import L from "leaflet";
import { Polyline, CircleMarker, Tooltip, useMap } from "react-leaflet";

import NavBar from "../components/NavBar";
import FloorMap, { GraphOverlay, toLatLng } from "../components/FloorMap";
import LiveTrackingLayer from "../components/LiveTrackingLayer";
import LightStrip from "../components/LightStrip";
import { findRoom, roomAt, roomColor, searchRooms } from "../data/building";
import { directions, doorFor, route, snapToGraph } from "../data/routing";
import { useBuilding, useRouteGraph } from "../data/useBuilding";
import useLiveTracking from "../live/useLiveTracking";
import { api, getMyTag, identifyPhone, setMyTag } from "../live/tracker";
import { lightIdFor, lightsSupported } from "../live/lights";
import { connectNode, disconnectNode, sendCommand } from "../bluetooth";

import "../css/maps.css";
import "../css/nav.css";

const ARRIVED_M = 3;          // within this many metres of the door = arrived
const SNAP_MAX_M = 6;         // snap the live dot onto the hallway if it's this close
export const RESTROOM = "182";  // the demo destination: first-floor restroom by the elevators
const PULSE_MS = 2600;        // one trip of the light pulse along the route

// Zone tracking moves "you" from one zone's spot to the next (~14 m). Walk
// the dot there along the hallway instead of sliding it through the walls.
function useHallwayGlide(graph, target) {
    const shown = useRef(null);
    const [, setFrame] = useState(0);
    const key = target ? `${Math.round(target.x)},${Math.round(target.y)}` : "";
    useEffect(() => {
        if (!target) { shown.current = null; return; }
        const from = shown.current;
        if (!from || !graph) { shown.current = { x: target.x, y: target.y }; setFrame((n) => n + 1); return; }
        const r = route(graph, from, { name: "", roomNumber: "", center: [target.x, target.y] });
        const pts = r?.points?.length ? r.points : [[from.x, from.y], [target.x, target.y]];
        const lens = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
        const total = lens.reduce((a, b) => a + b, 0);
        if (!total) { shown.current = { x: target.x, y: target.y }; return; }
        const dur = Math.min(2000, Math.max(500, total * 4)); // ~4 ms per map px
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

// A bright dot that runs along the route from you to the door, over and over,
// so the direction to walk is obvious at a glance.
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
    const lens = [];
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        const d = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
        lens.push(d);
        total += d;
    }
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
    return (
        <CircleMarker center={toLatLng(floor, p[0], p[1])} radius={6} interactive={false}
                      pathOptions={{ color: "#bfdbfe", weight: 3, fillColor: "#ffffff", fillOpacity: 1 }} />
    );
}

// Fits the route when directions start, then keeps "you" on screen.
function NavCamera({ floor, points, me, active }) {
    const map = useMap();
    const fittedFor = useRef(null);
    useEffect(() => {
        if (!active || !points?.length) { fittedFor.current = null; return; }
        const key = `${points.at(-1)}`;
        if (fittedFor.current === key) return;
        fittedFor.current = key;
        map.fitBounds(L.latLngBounds(points.map(([x, y]) => toLatLng(floor, x, y))), { padding: [60, 60], maxZoom: 0 });
    }, [active, points, floor, map]);
    useEffect(() => {
        if (active && me) map.panInside(toLatLng(floor, me.x, me.y), { padding: [60, 60] });
    }, [active, me?.x, me?.y]); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
}

// Zooms to a room picked from search / the directory.
function FocusRoom({ floor, room }) {
    const map = useMap();
    useEffect(() => {
        if (!room) return;
        const b = L.latLngBounds(room.polygon.map(([x, y]) => toLatLng(floor, x, y)));
        map.fitBounds(b, { padding: [90, 90], maxZoom: 1 });
    }, [room?.id]); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
}

function Maps() {
    const { data, error } = useBuilding();
    const live = useLiveTracking();
    const [params, setParams] = useSearchParams();
    const debug = params.has("debug");

    const [level, setLevel] = useState(null);
    const [query, setQuery] = useState("");
    const [hidden, setHidden] = useState(() => new Set());
    const [navigating, setNavigating] = useState(false);
    const [myTag, setMyTagState] = useState(getMyTag);
    const [lights, setLights] = useState({ connected: false, status: "" });
    const [showLegend, setShowLegend] = useState(false);

    // on the Pi's Wi-Fi this phone is tracked by its own packets: learn its tag
    useEffect(() => {
        identifyPhone().then((tag) => { if (tag) setMyTagState(tag); });
    }, []);

    const rooms = data?.rooms ?? [];
    const floors = data?.floors ?? [];
    const selectedRoom = useMemo(() => findRoom(rooms, params.get("room")), [rooms, params]);

    // start on the first floor (or the floor of a linked room)
    useEffect(() => {
        if (!data || level !== null) return;
        const linked = findRoom(data.rooms, params.get("room"));
        setLevel(linked?.level ?? data.floors.find((f) => f.level === 1)?.level ?? data.floors[0]?.level ?? null);
    }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (selectedRoom && selectedRoom.level !== null) setLevel(selectedRoom.level);
        // "?go" (from /demo): start directions straight away, then drop it so "End directions" sticks
        if (selectedRoom && params.has("go")) {
            setNavigating(true);
            const next = new URLSearchParams(params);
            next.delete("go");
            setParams(next, { replace: true });
        }
    }, [selectedRoom?.id]); // eslint-disable-line react-hooks/exhaustive-deps

    const floor = floors.find((f) => f.level === level) ?? null;
    const floorRooms = useMemo(() => rooms.filter((r) => r.level === level), [rooms, level]);
    const categories = useMemo(() => [...new Set(floorRooms.map((r) => r.category))].sort(), [floorRooms]);
    const results = useMemo(() => searchRooms(rooms, query).slice(0, 8), [rooms, query]);

    const routeLevel = selectedRoom?.level ?? level;
    const graph = useRouteGraph(routeLevel);

    // which live tag is "me": the one picked on this phone, or the only one around
    const placedTags = live.tags.filter((t) => t.x !== null);
    const meTagId = myTag || (placedTags.length === 1 ? placedTags[0].id : "");
    const me = placedTags.find((t) => t.id === meTagId) ?? null;
    const pxPerMeter = live.model?.pxPerMeter ?? 13;

    // live dot snapped onto the hallway when it's close to one
    const lastSnap = useRef(null);
    const meSnapped = useMemo(() => {
        if (!me || !graph || me.floor !== graph.floor) return (lastSnap.current = null);
        const s = snapToGraph(graph, me.x, me.y, lastSnap.current);
        lastSnap.current = s && s.d <= SNAP_MAX_M * pxPerMeter ? { x: s.x, y: s.y } : { x: me.x, y: me.y };
        return lastSnap.current;
    }, [me?.x, me?.y, me?.floor, graph, pxPerMeter]); // eslint-disable-line react-hooks/exhaustive-deps

    const usingLive = Boolean(meSnapped);
    const meShown = useHallwayGlide(graph, meSnapped);
    const start = meSnapped ?? graph?.start ?? null;

    const nav = useMemo(() => {
        if (!navigating || !selectedRoom || !graph || !start || selectedRoom.level !== graph.floor) return null;
        const r = route(graph, start, selectedRoom);
        if (!r) return null;
        const meters = r.lengthPx / pxPerMeter;
        return { ...r, meters, steps: directions(r.points, pxPerMeter, selectedRoom.name) };
    }, [navigating, selectedRoom, graph, start?.x, start?.y, pxPerMeter]); // eslint-disable-line react-hooks/exhaustive-deps

    // zone tracking: arriving = reaching the zone whose scanner is closest to the door
    const destZone = useMemo(() => {
        if (!selectedRoom || !graph) return null;
        const door = doorFor(graph, selectedRoom);
        const placed = live.nodes.filter((n) => n.placed && n.floor === selectedRoom.level);
        placed.sort((a, b) => Math.hypot(a.x - door.x, a.y - door.y) - Math.hypot(b.x - door.x, b.y - door.y));
        return placed[0]?.id ?? null;
    }, [selectedRoom?.id, graph, live.nodes.map((n) => n.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps
    const inDestZone = live.tracking === "zones" && me?.zone && me.zone === destZone;
    const arrived = Boolean(nav && usingLive && (nav.meters <= ARRIVED_M || inDestZone));
    const restroom = useMemo(() => findRoom(rooms, RESTROOM), [rooms]);

    // tell the tracker what we're doing: /live shows the route, and the tracker
    // favours positions along the route we're showing (keeps the dot from
    // wandering into side hallways). Sent every few seconds as the route updates.
    const lightId = lightIdFor(selectedRoom);
    const routeRef = useRef(null);
    routeRef.current = nav?.points ?? null;
    useEffect(() => {
        if (!navigating || !meTagId || live.status !== "live") return;
        const send = () => api("nav", { method: "POST", body: { tag: meTagId, room: selectedRoom?.id, roomName: selectedRoom?.name,
                                                                 roomNumber: selectedRoom?.roomNumber, route: routeRef.current } }).catch(() => {});
        send();
        const timer = setInterval(send, 3000);
        return () => {
            clearInterval(timer);
            api("nav", { method: "POST", body: { tag: meTagId, room: null } }).catch(() => {});
        };
    }, [navigating, meTagId, selectedRoom?.id, live.status === "live"]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!lights.connected) return;
        if (navigating && lightId && !arrived) sendCommand(`nav ${lightId}`).catch(() => {});
        else if (navigating && arrived) sendCommand("arrived").catch(() => {});
        else sendCommand("clear").catch(() => {});
    }, [lights.connected, navigating, lightId, arrived]);

    function selectRoom(room) {
        const next = new URLSearchParams(params);
        if (room) next.set("room", room.id);
        else next.delete("room");
        setParams(next, { replace: true });
        setNavigating(false);
        setQuery("");
    }

    function toggleCategory(cat) {
        setHidden((prev) => {
            const next = new Set(prev);
            next.has(cat) ? next.delete(cat) : next.add(cat);
            return next;
        });
    }

    function chooseTag(id) {
        setMyTag(id);
        setMyTagState(id);
    }

    async function connectLights() {
        try {
            const name = await connectNode(
                (msg) => setLights((l) => ({ ...l, status: msg.ok ? `lights: ${msg.cmd}` : "lights error" })),
                () => setLights({ connected: false, status: "lights disconnected" }),
            );
            setLights({ connected: true, status: `connected to ${name}` });
        } catch (err) {
            setLights({ connected: false, status: err.message });
        }
    }

    if (error) return <><NavBar /><p className="nv-message">Could not load the map: {error}</p></>;
    if (!data || !floor) return <><NavBar /><p className="nv-message">Loading Drosdick Hall map...</p></>;

    const meRoom = me ? roomAt(rooms, me.x, me.y, me.floor) : null;
    const nextStep = nav?.steps[0];

    return (
        <>
            <NavBar />
            <main className="maps-page nv-page">
                <header className="nv-header">
                    <div>
                        <h1>{data.building?.name ?? "Drosdick Hall"}</h1>
                        <p className="nv-sub">Search for a room or tap one on the map, then get directions.</p>
                    </div>
                    <div className={`floor-selector ${navigating ? "nv-hide-phone" : ""}`} aria-label="Choose a floor">
                        {floors.map((f) => (
                            <button key={f.id} type="button" className={f.level === level ? "active-floor" : ""}
                                    onClick={() => setLevel(f.level)}>{f.name}</button>
                        ))}
                    </div>
                </header>

                <div className={`nv-search ${navigating ? "nv-hide-phone" : ""}`}>
                    <input type="search" placeholder="Search rooms, e.g. 105, Brain Lab, restroom" value={query}
                           onChange={(e) => setQuery(e.target.value)} aria-label="Search rooms" />
                    {results.length > 0 && (
                        <ul className="nv-results">
                            {results.map((r) => (
                                <li key={r.id}>
                                    <button type="button" onClick={() => selectRoom(r)}>
                                        <span className="nv-swatch" style={{ background: roomColor(r.category) }} />
                                        <strong>{r.name}</strong>
                                        <small>{[r.roomNumber !== r.name && r.roomNumber, r.category,
                                                 floors.find((f) => f.level === r.level)?.name].filter(Boolean).join(" · ")}</small>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                    {query && results.length === 0 && <p className="nv-results nv-empty">No rooms match "{query}"</p>}
                </div>

                <div className="nv-layout">
                    <div className="nv-map-col">
                        <FloorMap floor={floor} rooms={floorRooms} selectedRoomId={selectedRoom?.id}
                                  hiddenCategories={hidden} onRoomClick={selectRoom}>
                            {debug && <GraphOverlay graph={graph} floor={floor} />}
                            {nav && graph?.floor === floor.level && (
                                <>
                                    <Polyline positions={nav.points.map(([x, y]) => toLatLng(floor, x, y))}
                                              pathOptions={{ color: "#ffffff", weight: 10, opacity: 0.9 }} interactive={false} />
                                    <Polyline positions={nav.points.map(([x, y]) => toLatLng(floor, x, y))}
                                              pathOptions={{ color: "#2563eb", weight: 6, className: "nv-route" }} interactive={false} />
                                    {!arrived && <RoutePulse floor={floor} points={nav.points} />}
                                    {!usingLive && (
                                        <CircleMarker center={toLatLng(floor, start.x, start.y)} radius={9}
                                                      pathOptions={{ color: "#fff", weight: 3, fillColor: "#16a34a", fillOpacity: 1 }}>
                                            <Tooltip permanent direction="top" offset={[0, -8]}>{graph.start?.label ?? "Start"}</Tooltip>
                                        </CircleMarker>
                                    )}
                                </>
                            )}
                            <LiveTrackingLayer live={live} floor={floor} showNodes={debug || !navigating}
                                               glideMs={1}
                                               meTag={meTagId} positions={meShown && me ? { [me.id]: meShown } : undefined} />
                            <NavCamera floor={floor} points={nav?.points} me={meSnapped} active={Boolean(nav)} />
                            <FocusRoom floor={floor} room={navigating ? null : selectedRoom} />
                        </FloorMap>
                        <div className={`nv-chip ${live.status} ${nav ? "nav" : ""} ${arrived ? "arrived" : ""}`}>
                            <span className={`live-dot ${live.status}`} />
                            {nav
                                ? arrived ? `You've arrived at ${selectedRoom.name}`
                                    : <><b>{nextStep && nextStep.meters > 0 ? `In ${nextStep.meters} m, ` : ""}{nextStep?.text}</b>
                                        <small>{Math.max(1, Math.round(nav.meters))} m to go</small></>
                                : live.status === "live"
                                ? me ? `Live: you're ${me.zoneName ? `in ${me.zoneName}` : meRoom ? `in ${meRoom.name}` : "in the hallway"}`
                                    : `Live tracking on · ${placedTags.length} tag${placedTags.length === 1 ? "" : "s"}`
                                : "Live tracking offline"}
                        </div>
                    </div>

                    <aside className="nv-side">
                        {selectedRoom ? (
                            <section className="nv-card">
                                <div className="nv-card-head">
                                    <div>
                                        <h2>{selectedRoom.name}</h2>
                                        <p className="nv-sub">
                                            {[selectedRoom.roomNumber !== selectedRoom.name && `Room ${selectedRoom.roomNumber}`,
                                              selectedRoom.category, floors.find((f) => f.level === selectedRoom.level)?.name]
                                                .filter(Boolean).join(" · ")}
                                        </p>
                                    </div>
                                    <button type="button" className="nv-x" aria-label="Close" onClick={() => selectRoom(null)}>×</button>
                                </div>
                                {selectedRoom.description && <p>{selectedRoom.description}</p>}

                                {!navigating ? (
                                    <button type="button" className="nv-btn primary" onClick={() => setNavigating(true)}
                                            disabled={!graph || selectedRoom.level !== graph.floor}>
                                        Directions
                                    </button>
                                ) : (
                                    <button type="button" className="nv-btn" onClick={() => setNavigating(false)}>End directions</button>
                                )}
                                {graph === null && <p className="nv-sub">Directions aren't mapped for this floor yet.</p>}
                            </section>
                        ) : (
                            <section className="nv-card nv-hint">
                                {restroom && (
                                    <button type="button" className="nv-quick" onClick={() => { selectRoom(restroom); setNavigating(true); }}>
                                        Take me to the restroom
                                    </button>
                                )}
                                <h2>Where to?</h2>
                                <p className="nv-sub">Search above or tap a room on the map.</p>
                            </section>
                        )}

                        {navigating && nav && (
                            <section className={`nv-card nv-nav ${arrived ? "arrived" : ""}`}>
                                {arrived ? (
                                    <h2>You've arrived at {selectedRoom.name}</h2>
                                ) : (
                                    <>
                                        <p className="nv-big">{Math.max(1, Math.round(nav.meters))} m
                                            <small> · about {Math.max(1, Math.round(nav.meters / 1.3 / 60))} min walk</small></p>
                                        {nextStep && (
                                            <p className="nv-next">
                                                {nextStep.meters > 0 ? `In ${nextStep.meters} m, ` : ""}{nextStep.text}
                                            </p>
                                        )}
                                        <ol className="nv-steps">
                                            {nav.steps.slice(1).map((s, i) => <li key={i}>then {s.meters} m, {s.text}</li>)}
                                        </ol>
                                    </>
                                )}
                                <LightStrip lights={live.lights} compact />
                                <p className="nv-sub">
                                    From: {usingLive ? `your live position${me?.zoneName ? ` (${me.zoneName})` : ""}` : `${graph.start?.label ?? "the entrance"}${live.status === "live" ? " (no live position for you yet)" : ""}`}
                                </p>
                                {placedTags.length > 1 && (
                                    <label className="nv-field">
                                        I'm carrying
                                        <select value={meTagId} onChange={(e) => chooseTag(e.target.value)}>
                                            <option value="">choose a tag</option>
                                            {placedTags.map((t) => <option key={t.id} value={t.id}>{t.id}</option>)}
                                        </select>
                                    </label>
                                )}
                                {lightsSupported() && (
                                    <div className="nv-lights">
                                        {lights.connected
                                            ? <button type="button" className="nv-btn small" onClick={disconnectNode}>Disconnect wall lights</button>
                                            : <button type="button" className="nv-btn small" onClick={connectLights}>Connect wall lights</button>}
                                        <span className="nv-sub">{lightId ? lights.status : "No wall lights on this route"}</span>
                                    </div>
                                )}
                            </section>
                        )}

                        <section className="nv-card">
                            <button type="button" className="nv-legend-toggle" onClick={() => setShowLegend(!showLegend)}>
                                Room types {showLegend ? "▴" : "▾"}
                            </button>
                            {showLegend && (
                                <div className="nv-legend">
                                    {categories.map((c) => (
                                        <label key={c}>
                                            <input type="checkbox" checked={!hidden.has(c)} onChange={() => toggleCategory(c)} />
                                            <span className="nv-swatch" style={{ background: roomColor(c) }} />
                                            {c}
                                        </label>
                                    ))}
                                    <div className="nv-legend-actions">
                                        <button type="button" onClick={() => setHidden(new Set())}>Show all</button>
                                        <button type="button" onClick={() => setHidden(new Set(categories))}>Hide all</button>
                                    </div>
                                </div>
                            )}
                        </section>
                        <p className="nv-foot">Map data: {data.source === "supabase" ? "live database" : "offline copy"}</p>
                    </aside>
                </div>
            </main>
        </>
    );
}

export default Maps;
