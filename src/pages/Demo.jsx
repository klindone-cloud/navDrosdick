import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CircleMarker, Polyline, Tooltip, useMap } from "react-leaflet";
import L from "leaflet";

import NavBar from "../components/NavBar";
import FloorMap, { toLatLng } from "../components/FloorMap";
import LiveTrackingLayer from "../components/LiveTrackingLayer";
import { findRoom } from "../data/building";
import { route } from "../data/routing";
import { useBuilding, useRouteGraph } from "../data/useBuilding";
import useLiveTracking from "../live/useLiveTracking";
import { SAMPLE_SECONDS, measure, saveDistance, saveOneMeter } from "../live/calibrate";
import { api } from "../live/tracker";

import "../css/maps.css";
import "../css/nav.css";

const DEMO_LEVEL = 1;
// the presentation ends at the east restrooms (a scanner is mounted right by them)
const DEMO_ROOMS = ["182", "181"];
const ROOM_KEY = "navDemoRoom";
// where the 3 scanners are mounted in Drosdick (map px), in walking order
const SPOTS = [
    { name: "Bottom of the east hallway", hint: "where the east hallway starts, at the main hall", x: 780, y: 597 },
    { name: "In front of the elevators", hint: "beside the Pi, facing elevators 1 and 2", x: 778, y: 535, pi: true },
    { name: "Just past the restrooms", hint: "in the east hallway just north of restrooms 181/182", x: 775, y: 325 },
]
const SPOT_PX = 15;           // a scanner within this of a spot counts as mounted there
const PI_OFFSET = [18, 0];    // where the Pi is drawn relative to its scanner (map px)
const FAR_M = 5;
const CALIBRATED_KEY = "navDemoCalibrated";

// zoom the map to the demo route once it's known
function FitRoute({ floor, points }) {
    const map = useMap();
    const done = useRef(false);
    useEffect(() => {
        if (done.current || !points?.length) return;
        done.current = true;
        map.fitBounds(L.latLngBounds(points.map(([x, y]) => toLatLng(floor, x, y))), { padding: [30, 30] });
    }, [points, floor, map]);
    return null;
}

// defined outside Demo so inputs inside keep focus across live updates
function Step({ done, n, title, children }) {
    return (
        <section className={`nv-card nv-step ${done ? "done" : ""}`}>
            <h2><span className="nv-step-n">{done ? "✓" : n}</span>{title}</h2>
            {children}
        </section>
    );
}

// Every check for tonight's dry run and Thursday's demo on one phone page:
// where things go, whether each scanner and the tag are up, a two-step
// calibration, and one tap into the real directions.
function Demo() {
    const { data } = useBuilding();
    const live = useLiveTracking();
    const graph = useRouteGraph(DEMO_LEVEL);
    const [busy, setBusy] = useState("");   // "1m" | "far"
    const [left, setLeft] = useState(0);    // seconds left while measuring
    const [message, setMessage] = useState("");
    const [farM, setFarM] = useState(String(FAR_M));
    const [calId, setCalId] = useState("");  // scanner locked in once calibration starts
    const [calibrated, setCalibrated] = useState(() => localStorage.getItem(CALIBRATED_KEY) ?? "");
    const [roomKey, setRoomKey] = useState(() => localStorage.getItem(ROOM_KEY) || DEMO_ROOMS[0]);
    const [spotMsg, setSpotMsg] = useState("");

    useEffect(() => {
        if (!busy) return;
        setLeft(SAMPLE_SECONDS);
        const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
        return () => clearInterval(t);
    }, [busy]);

    const floor = data?.floors.find((f) => f.level === DEMO_LEVEL) ?? null;
    const floorRooms = useMemo(() => (data?.rooms ?? []).filter((r) => r.level === DEMO_LEVEL), [data]);
    const demoRooms = useMemo(() => (data ? DEMO_ROOMS.map((k) => findRoom(data.rooms, k)).filter(Boolean) : []), [data]);
    const room = demoRooms.find((r) => r.roomNumber === roomKey) ?? demoRooms[0] ?? null;
    const preview = useMemo(() => (graph && room ? route(graph, SPOTS[0], room) : null), [graph, room]);

    // which scanner is mounted at each spot
    const at = (spot) => live.nodes.find((n) => n.placed && n.floor === DEMO_LEVEL && Math.hypot(n.x - spot.x, n.y - spot.y) <= SPOT_PX) ?? null;
    const spots = SPOTS.map((sp) => ({ ...sp, node: at(sp) }));
    const scanners = spots.map((sp) => sp.node).filter(Boolean);
    const online = scanners.filter((n) => n.online);
    const elsewhere = live.nodes.filter((n) => !scanners.includes(n));

    const tag = [...live.tags].sort((a, b) => b.heardBy.length - a.heardBy.length)[0] ?? null;
    const heard = tag?.heardBy ?? [];
    const strongest = [...heard].sort((a, b) => b.rssi - a.rssi)[0] ?? null;
    const calNode = live.nodes.find((n) => n.id === (calId || strongest?.node)) ?? null;
    const model = live.model ?? { txPower: -59, pathLossExponent: 2.5 };
    const placedTag = tag && tag.x !== null ? tag : null;
    const nearest = placedTag && scanners.length
        ? scanners.reduce((best, n) => (Math.hypot(n.x - placedTag.x, n.y - placedTag.y) < Math.hypot(best.x - placedTag.x, best.y - placedTag.y) ? n : best))
        : null;

    const steps = {
        wifi: live.status === "live",
        scanners: spots.every((sp) => sp.node?.online),
        tag: heard.length >= 2,
        calibrate: Boolean(calibrated),
        walk: Boolean(placedTag),
    };
    const ready = steps.wifi && steps.scanners && steps.tag && steps.walk;

    // "the tag is touching the scanner at this spot": the scanner hearing it loudest is the one there
    async function assign(spot) {
        if (!strongest) return;
        if (strongest.rssi < -65) return setSpotMsg(`Loudest is ${strongest.node} at only ${strongest.rssi} dBm: hold the tag right against the scanner and try again.`);
        const others = live.nodes.filter((n) => n.id !== strongest.node && n.placed && Math.hypot(n.x - spot.x, n.y - spot.y) <= SPOT_PX);
        try {
            await api(`nodes/${encodeURIComponent(strongest.node)}`, { method: "POST", body: { x: spot.x, y: spot.y, floor: DEMO_LEVEL, name: spot.name } });
            // whatever was marked at this spot before isn't there: take it off the map until it's assigned
            await Promise.all(others.map((n) => api(`nodes/${encodeURIComponent(n.id)}`, { method: "POST", body: { x: null, y: null } })));
            setSpotMsg(`${strongest.node} is the scanner at "${spot.name}" (${strongest.rssi} dBm).`);
        } catch (err) {
            setSpotMsg(`Didn't save: ${err.message}`);
        }
    }

    function chooseRoom(key) {
        localStorage.setItem(ROOM_KEY, key);
        setRoomKey(key);
    }

    async function calibrate(kind) {
        if (!tag || !calNode) return;
        const name = calNode.name || calNode.id;
        setCalId(calNode.id);
        setBusy(kind);
        setMessage("");
        try {
            const rssi = await measure(tag.id, calNode.id, name);
            if (kind === "1m") {
                const r = await saveOneMeter(rssi, calNode.id, live.nodes, true);
                setMessage(`Saved ${r} dBm at 1 m. Now step back ${farM} m and press the second button.`);
            } else {
                const d = Number(farM);
                const n = await saveDistance(rssi, d, model.txPower);
                const stamp = new Date().toLocaleString();
                localStorage.setItem(CALIBRATED_KEY, stamp);
                setCalibrated(stamp);
                setMessage(`Saved: fade ${n} (${Math.round(rssi)} dBm at ${d} m). Calibration done.`);
            }
        } catch (err) {
            setMessage(`Didn't save: ${err.message}`);
        }
        setBusy("");
    }

    return (
        <>
            <NavBar />
            <main className="maps-page nv-page nv-demo">
                <header className="nv-header">
                    <div>
                        <h1>Demo setup</h1>
                        <p className="nv-sub">
                            <span className={`live-dot ${live.status}`} />{" "}
                            {live.status === "live"
                                ? `Connected · ${online.length}/${scanners.length} scanners online · ${tag ? `tag heard by ${heard.length}` : "no tag yet"}`
                                : "Not connected to the tracker yet (see step 1)"}
                        </p>
                    </div>
                </header>

                {ready && room && (
                    <Link className="nv-btn primary nv-go" to={`/demo?go&to=${encodeURIComponent(room.roomNumber)}`}>
                        Everything's ready: start the demo →
                    </Link>
                )}

                {floor && (
                    <div className="nv-map-col">
                        <FloorMap floor={floor} rooms={floorRooms} selectedRoomId={room?.id} className="indoor-map nv-demo-map">
                            {preview && (
                                <Polyline positions={preview.points.map(([x, y]) => toLatLng(floor, x, y))}
                                          pathOptions={{ color: "#2563eb", weight: 5, opacity: 0.45, dashArray: "8 8" }} interactive={false} />
                            )}
                            {spots.filter((sp) => sp.pi).map((sp) => (
                                <CircleMarker key="pi" center={toLatLng(floor, sp.x + PI_OFFSET[0], sp.y + PI_OFFSET[1])} radius={8}
                                              pathOptions={{ color: "#fff", weight: 3, fillColor: "#7c3aed", fillOpacity: 1 }}>
                                    <Tooltip permanent direction="right" offset={[8, 0]}>Pi</Tooltip>
                                </CircleMarker>
                            ))}
                            {spots.map((sp, i) => (
                                <CircleMarker key={sp.name} center={toLatLng(floor, sp.x, sp.y)} radius={11}
                                              pathOptions={{ color: "#fff", weight: 3, fillOpacity: 1,
                                                             fillColor: sp.node?.online ? "#16a34a" : sp.node ? "#dc2626" : "#94a3b8" }}>
                                    <Tooltip permanent direction="top" offset={[0, -10]}>{i + 1}</Tooltip>
                                </CircleMarker>
                            ))}
                            <LiveTrackingLayer live={live} floor={floor} showNodes={false} />
                            <FitRoute floor={floor} points={preview ? [...preview.points, ...SPOTS.map((sp) => [sp.x, sp.y])] : null} />
                        </FloorMap>
                        <p className="nv-sub nv-map-key">
                            <b className="k-scan">●</b> scanner (green = online, red = offline, grey = not assigned) · <b className="k-pi">●</b> Pi · dashed line = demo route · blue dot = the tag
                        </p>
                    </div>
                )}

                <Step done={steps.wifi} n={1} title="Pi on, phone on its WiFi">
                    <p>Plug the Pi in at the purple <b>Pi</b> spot (in front of the elevators, next to scanner 2).
                        About a minute later its network appears. On your phone join <b>navDrosdick</b>, password <b>drosdick</b>,
                        and open <b>10.42.0.1/demo</b>. If the phone says "No internet", that's expected: stay connected.</p>
                </Step>

                <Step done={steps.scanners} n={2} title="Mount the scanners">
                    <p className="nv-sub">Chest height if you can, not behind metal, each on USB power. They join the Pi's WiFi by themselves within a minute.
                        To tell the map which board is where: hold the tag <b>against</b> a scanner and tap <b>"Tag's here"</b> on its spot.</p>
                    <ul className="nv-demo-list">
                        {spots.map((sp, i) => {
                            const n = sp.node;
                            const h = n && heard.find((x) => x.node === n.id);
                            return (
                                <li key={sp.name}>
                                    <span className="nv-step-n small">{i + 1}</span>
                                    <span><b>{sp.name}</b> <small>{n ? `(${n.id})` : "· not assigned"}</small><br /><small>{sp.hint}</small></span>
                                    <span className="nv-spot-side">
                                        <span className={`nv-pill ${n?.online ? "ok" : "bad"}`}>
                                            {!n ? "?" : n.online ? (h ? `online · ${h.rssi} dBm` : "online") : "offline"}
                                        </span>
                                        <button type="button" className="nv-btn small" disabled={!strongest} onClick={() => assign(sp)}>Tag's here</button>
                                    </span>
                                </li>
                            );
                        })}
                    </ul>
                    {elsewhere.length > 0 && (
                        <p className="nv-sub">Not assigned to a spot: {elsewhere.map((n) => `${n.id} (${n.online ? "online" : "offline"})`).join(", ")}</p>
                    )}
                    {spotMsg && <p className="nv-banner">{spotMsg}</p>}
                </Step>

                <Step done={steps.tag} n={3} title="Turn on the tag">
                    <p>Power the tag board (USB power bank) and keep it in your pocket or hand. {tag
                        ? <>It's <b>{tag.id}</b>, heard by {heard.length} scanner{heard.length === 1 ? "" : "s"}.</>
                        : "Waiting to hear it..."}</p>
                    {tag && heard.length < 2 && <p className="nv-sub">It needs at least 2 scanners hearing it; walk toward scanner 2.</p>}
                </Step>

                <Step done={steps.calibrate} n={4} title="Calibrate (1 minute)">
                    {!tag || !calNode ? <p className="nv-sub">Needs the tag (step 3).</p> : (
                        <>
                            <p>Stand by scanner <b>{calNode.name || calNode.id}</b>{calId ? "" : " (the one hearing the tag best)"}.
                                Hold the tag in the open, chest height, and keep still while it measures ({SAMPLE_SECONDS} s).</p>
                            <ol className="nv-calib">
                                <li>Tag <b>1 m</b> from the scanner:
                                    <button type="button" className="nv-btn small" disabled={Boolean(busy)} onClick={() => calibrate("1m")}>
                                        {busy === "1m" ? `Measuring... ${left}` : "Measure 1 m"}
                                    </button>
                                </li>
                                <li>Step back
                                    <input className="nv-num" type="number" min="2" step="0.5" value={farM} onChange={(e) => setFarM(e.target.value)} /> m
                                    (about {Math.round(Number(farM) / 0.75) || 7} steps):
                                    <button type="button" className="nv-btn small" disabled={Boolean(busy)} onClick={() => calibrate("far")}>
                                        {busy === "far" ? `Measuring... ${left}` : `Measure ${farM} m`}
                                    </button>
                                </li>
                            </ol>
                            <p className="nv-sub">Now: {model.txPower} dBm at 1 m, fade {model.pathLossExponent}{calibrated ? ` · calibrated ${calibrated}` : " · not calibrated on this phone yet"}</p>
                        </>
                    )}
                    {message && <p className="nv-banner">{message}</p>}
                </Step>

                <Step done={steps.walk} n={5} title="Walk test">
                    <p>Start at scanner 1 (bottom of the east hallway) and walk up past the elevators toward the restrooms. The blue dot should follow you along the dashed line, a step or two behind.</p>
                    <p className="nv-sub">{placedTag ? `Right now: closest to ${nearest?.name || nearest?.id || "?"}.` : "No position yet."}</p>
                </Step>

                {demoRooms.length > 1 && (
                    <div className="nv-row nv-room-pick">
                        Demo destination:
                        {demoRooms.map((r) => (
                            <button key={r.id} type="button" className={`nv-btn small ${r.id === room?.id ? "primary" : ""}`}
                                    onClick={() => chooseRoom(r.roomNumber)}>{r.name} {r.roomNumber}</button>
                        ))}
                    </div>
                )}
                {room && (
                    <Link className={`nv-btn ${ready ? "primary" : ""} nv-go`} to={`/demo?go&to=${encodeURIComponent(room.roomNumber)}`}>
                        Start the demo: directions to {room.name} →
                    </Link>
                )}
                <p className="nv-foot">
                    Stand at scanner 1 (bottom of the east hallway) first, then tap Start. · <Link to="/live">Live view</Link> · <Link to="/setup">Setup</Link>
                </p>
            </main>
        </>
    );
}

export default Demo;
