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

import "../css/maps.css";
import "../css/nav.css";

const DEMO_ROOM = "105";      // Multispace Lab: the presentation route ends here
const DEMO_LEVEL = 1;
const PI_OFFSET = [-60, 0];   // where the Pi is drawn, next to the middle scanner (map px)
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

    useEffect(() => {
        if (!busy) return;
        setLeft(SAMPLE_SECONDS);
        const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
        return () => clearInterval(t);
    }, [busy]);

    const floor = data?.floors.find((f) => f.level === DEMO_LEVEL) ?? null;
    const floorRooms = useMemo(() => (data?.rooms ?? []).filter((r) => r.level === DEMO_LEVEL), [data]);
    const room = useMemo(() => (data ? findRoom(data.rooms, DEMO_ROOM) : null), [data]);
    const preview = useMemo(() => (graph && room && graph.start ? route(graph, graph.start, room) : null), [graph, room]);

    // scanners numbered in walking order (nearest the entrance first)
    const start = graph?.start ?? { x: 0, y: 0 };
    const scanners = live.nodes.filter((n) => n.placed && n.floor === DEMO_LEVEL)
        .sort((a, b) => Math.hypot(a.x - start.x, a.y - start.y) - Math.hypot(b.x - start.x, b.y - start.y));
    const online = scanners.filter((n) => n.online);
    const middle = scanners[Math.floor((scanners.length - 1) / 2)] ?? null;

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
        scanners: scanners.length > 0 && online.length === scanners.length,
        tag: heard.length >= 2,
        calibrate: Boolean(calibrated),
        walk: Boolean(placedTag),
    };
    const ready = steps.wifi && steps.scanners && steps.tag && steps.walk;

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
                    <Link className="nv-btn primary nv-go" to={`/maps?room=${encodeURIComponent(room.id)}&go=1`}>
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
                            {middle && (
                                <CircleMarker center={toLatLng(floor, middle.x + PI_OFFSET[0], middle.y + PI_OFFSET[1])} radius={9}
                                              pathOptions={{ color: "#fff", weight: 3, fillColor: "#7c3aed", fillOpacity: 1 }}>
                                    <Tooltip permanent direction="left" offset={[-8, 0]}>Pi</Tooltip>
                                </CircleMarker>
                            )}
                            {scanners.map((n, i) => (
                                <CircleMarker key={n.id} center={toLatLng(floor, n.x, n.y)} radius={11}
                                              pathOptions={{ color: "#fff", weight: 3, fillColor: n.online ? "#16a34a" : "#dc2626", fillOpacity: 1 }}>
                                    <Tooltip permanent direction="top" offset={[0, -10]}>{i + 1}</Tooltip>
                                </CircleMarker>
                            ))}
                            <LiveTrackingLayer live={live} floor={floor} showNodes={false} />
                            <FitRoute floor={floor} points={preview?.points} />
                        </FloorMap>
                        <p className="nv-sub nv-map-key">
                            <b className="k-scan">●</b> scanner (green = online) · <b className="k-pi">●</b> Pi · dashed line = demo route to 105 · blue dot = the tag
                        </p>
                    </div>
                )}

                <Step done={steps.wifi} n={1} title="Pi on, phone on its WiFi">
                    <p>Plug the Pi in at the purple <b>Pi</b> spot (any outlet near scanner {middle ? scanners.indexOf(middle) + 1 : 2}).
                        About a minute later its network appears. On your phone join <b>navDrosdick</b>, password <b>drosdick</b>,
                        and open <b>10.42.0.1/demo</b>. If the phone says "No internet", that's expected: stay connected.</p>
                </Step>

                <Step done={steps.scanners} n={2} title="Mount the scanners">
                    <p className="nv-sub">Chest height, on the wall or a door frame, not behind metal. Each needs USB power. They join the Pi's WiFi by themselves within a minute.</p>
                    <ul className="nv-demo-list">
                        {scanners.map((n, i) => {
                            const h = heard.find((x) => x.node === n.id);
                            return (
                                <li key={n.id}>
                                    <span className="nv-step-n small">{i + 1}</span>
                                    <span><b>{n.name || n.id}</b> <small>({n.id})</small></span>
                                    <span className={`nv-pill ${n.online ? "ok" : "bad"}`}>
                                        {n.online ? (h ? `online · ${h.rssi} dBm` : "online") : "offline"}
                                    </span>
                                </li>
                            );
                        })}
                        {scanners.length === 0 && <li>No scanners placed yet: use <Link to="/setup">Setup</Link>.</li>}
                    </ul>
                </Step>

                <Step done={steps.tag} n={3} title="Turn on the tag">
                    <p>Power the tag board (USB power bank) and keep it in your pocket or hand. {tag
                        ? <>It's <b>{tag.id}</b>, heard by {heard.length} scanner{heard.length === 1 ? "" : "s"}.</>
                        : "Waiting to hear it..."}</p>
                    {tag && heard.length < 2 && <p className="nv-sub">It needs at least 2 scanners hearing it; walk toward the middle scanner.</p>}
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
                    <p>Walk from the entrance toward 105. The blue dot should follow you along the dashed line, a step or two behind.</p>
                    <p className="nv-sub">{placedTag ? `Right now: closest to ${nearest?.name || nearest?.id || "?"}.` : "No position yet."}</p>
                </Step>

                {room && (
                    <Link className={`nv-btn ${ready ? "primary" : ""} nv-go`} to={`/maps?room=${encodeURIComponent(room.id)}&go=1`}>
                        Start the demo: directions to {room.name} →
                    </Link>
                )}
                <p className="nv-foot">
                    Go back to the entrance first, then tap Start. · <Link to="/live">Live view</Link> · <Link to="/setup">Setup</Link>
                </p>
            </main>
        </>
    );
}

export default Demo;
