import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CircleMarker, Polyline } from "react-leaflet";

import NavBar from "../components/NavBar";
import FloorMap, { toLatLng } from "../components/FloorMap";
import LiveTrackingLayer from "../components/LiveTrackingLayer";
import { useBuilding } from "../data/useBuilding";
import useLiveTracking from "../live/useLiveTracking";
import { api, getAdminKey, setAdminKey, trackerBase } from "../live/tracker";

import "../css/maps.css";
import "../css/nav.css";

const SAMPLE_SECONDS = 6;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Phone page for installing scanners: place them on the map, calibrate the
// distance model, and watch live RSSI / distance while walking around.
function Setup() {
    const { data } = useBuilding();
    const live = useLiveTracking();
    const [level, setLevel] = useState(1);
    const [info, setInfo] = useState(null);
    const [adminKey, setKey] = useState(getAdminKey);
    const [message, setMessage] = useState("");

    const [tagId, setTagId] = useState("");
    const [nodeId, setNodeId] = useState("");
    const [knownM, setKnownM] = useState("3");
    const [busy, setBusy] = useState("");
    const [applyAll, setApplyAll] = useState(true);

    const [mode, setMode] = useState(null); // {kind:"place", node} | {kind:"measure", a?, b?}
    const [measureM, setMeasureM] = useState("");
    const [confirmDelete, setConfirmDelete] = useState("");

    useEffect(() => { api("info").then(setInfo).catch(() => setInfo(null)); }, [live.status]);

    const floor = data?.floors.find((f) => f.level === level) ?? data?.floors[0];
    const floorRooms = useMemo(() => (data?.rooms ?? []).filter((r) => r.level === floor?.level), [data, floor]);

    // default selections: the only/strongest tag, and the scanner hearing it best
    const tag = live.tags.find((t) => t.id === tagId) ?? live.tags[0] ?? null;
    const heard = tag?.heardBy ?? [];
    const reading = heard.find((h) => h.node === nodeId) ?? heard[0] ?? null;
    const node = live.nodes.find((n) => n.id === reading?.node) ?? null;
    const model = live.model ?? { txPower: -59, pathLossExponent: 2.5, pxPerMeter: 13 };
    const txFor = (n) => (Number.isFinite(n?.txPower) ? n.txPower : model.txPower);

    function report(promise, ok) {
        return promise.then(() => setMessage(ok)).catch((err) => setMessage(`Error: ${err.message}`));
    }

    async function collect() {
        await wait(SAMPLE_SECONDS * 1000);
        const res = await api(`samples?tag=${encodeURIComponent(tag.id)}&node=${encodeURIComponent(node.id)}&seconds=${SAMPLE_SECONDS}`);
        if (res.count < 3) throw new Error(`only ${res.count} readings; is the tag on and near ${node.id}?`);
        return res.median;
    }

    async function calibrateOneMeter() {
        if (!tag || !node) return;
        setBusy("1m");
        setMessage(`Hold still, 1 m from ${node.name || node.id}... (${SAMPLE_SECONDS} s)`);
        try {
            const rssi = Math.round(await collect());
            if (applyAll) {
                await api("model", { method: "POST", body: { txPower: rssi } });
                await Promise.all(live.nodes.filter((n) => Number.isFinite(n.txPower))
                    .map((n) => api(`nodes/${encodeURIComponent(n.id)}`, { method: "POST", body: { txPower: null } })));
            } else {
                await api(`nodes/${encodeURIComponent(node.id)}`, { method: "POST", body: { txPower: rssi } });
            }
            setMessage(`Saved: ${rssi} dBm at 1 m ${applyAll ? "for all scanners" : `for ${node.id}`}. Now try a farther distance.`);
        } catch (err) {
            setMessage(`Error: ${err.message}`);
        }
        setBusy("");
    }

    async function calibrateDistance() {
        const d = Number(knownM);
        if (!tag || !node || !(d > 1)) return setMessage("Enter a distance over 1 m.");
        setBusy("far");
        setMessage(`Hold still, ${d} m from ${node.name || node.id}... (${SAMPLE_SECONDS} s)`);
        try {
            const rssi = await collect();
            const n = (txFor(node) - rssi) / (10 * Math.log10(d));
            if (!(n >= 1 && n <= 6)) throw new Error(`got n=${n.toFixed(2)}, which is off; redo the 1 m step first`);
            await api("model", { method: "POST", body: { pathLossExponent: Math.round(n * 100) / 100 } });
            setMessage(`Saved: signal fade n=${n.toFixed(2)} (RSSI ${Math.round(rssi)} dBm at ${d} m).`);
        } catch (err) {
            setMessage(`Error: ${err.message}`);
        }
        setBusy("");
    }

    function onMapClick(x, y) {
        if (mode?.kind === "place") {
            report(api(`nodes/${encodeURIComponent(mode.node)}`, { method: "POST", body: { x, y, floor: floor.level } }),
                   `Placed ${mode.node} at (${x}, ${y}).`);
            setMode(null);
        } else if (mode?.kind === "measure") {
            if (!mode.a || mode.b) setMode({ kind: "measure", a: [x, y] });
            else setMode({ ...mode, b: [x, y] });
        }
    }

    function saveScale() {
        const m = Number(measureM);
        if (!mode?.a || !mode?.b || !(m > 0)) return;
        const px = Math.hypot(mode.b[0] - mode.a[0], mode.b[1] - mode.a[1]);
        report(api("model", { method: "POST", body: { pxPerMeter: Math.round((px / m) * 10) / 10 } }),
               `Scale saved: ${(px / m).toFixed(1)} map px per metre.`);
        setMode(null);
        setMeasureM("");
    }

    const unplaced = live.nodes.filter((n) => !n.placed);

    return (
        <>
            <NavBar />
            <main className="maps-page nv-page nv-setup">
                <header className="nv-header">
                    <div>
                        <h1>Tracking Setup</h1>
                        <p className="nv-sub">
                            <span className={`live-dot ${live.status}`} />{" "}
                            {live.status === "live"
                                ? `Tracker connected${info ? ` (${info.hostname})` : ""} · ${live.nodes.filter((n) => n.online).length}/${live.nodes.length} scanners online`
                                : `Can't reach the tracker at ${trackerBase() || window.location.origin}`}
                        </p>
                    </div>
                    {data && (
                        <div className="floor-selector">
                            {data.floors.map((f) => (
                                <button key={f.id} type="button" className={f.level === floor?.level ? "active-floor" : ""}
                                        onClick={() => setLevel(f.level)}>{f.name}</button>
                            ))}
                        </div>
                    )}
                </header>

                {message && <p className="nv-banner">{message}</p>}
                {info?.adminKeyRequired && (
                    <label className="nv-field nv-card">
                        Admin key (needed to change settings)
                        <input value={adminKey} onChange={(e) => { setKey(e.target.value); setAdminKey(e.target.value); }} />
                    </label>
                )}

                {/* ---- live distance + calibration ---- */}
                <section className="nv-card">
                    <h2>How close am I?</h2>
                    {!tag ? (
                        <p className="nv-sub">No tag heard yet. Turn on a NAVTAG (ESP32 tag, or a phone advertising as "NAVTAG-...").</p>
                    ) : (
                        <>
                            <div className="nv-row">
                                <label className="nv-field">Tag
                                    <select value={tag.id} onChange={(e) => setTagId(e.target.value)}>
                                        {live.tags.map((t) => <option key={t.id} value={t.id}>{t.id}</option>)}
                                    </select>
                                </label>
                                <label className="nv-field">Scanner
                                    <select value={reading?.node ?? ""} onChange={(e) => setNodeId(e.target.value)}>
                                        {heard.map((h) => <option key={h.node} value={h.node}>{live.nodes.find((n) => n.id === h.node)?.name || h.node}</option>)}
                                    </select>
                                </label>
                            </div>
                            {reading && (
                                <div className="nv-readout">
                                    <div><span className="nv-big">{reading.meters} m</span><small>estimated distance</small></div>
                                    <div><span className="nv-big">{reading.rssi}</span><small>dBm signal</small></div>
                                    <div className="nv-meter"><span style={{ width: `${Math.min(100, Math.max(4, (reading.rssi + 100) * 1.6))}%` }} /></div>
                                </div>
                            )}
                            <p className="nv-sub">
                                Model: {txFor(node)} dBm at 1 m{Number.isFinite(node?.txPower) ? " (this scanner)" : ""}, fade n={model.pathLossExponent}
                            </p>
                            <ol className="nv-calib">
                                <li>
                                    Hold the tag <b>1 m</b> from the scanner, in the open, then
                                    <button type="button" className="nv-btn small" disabled={Boolean(busy) || !node} onClick={calibrateOneMeter}>
                                        {busy === "1m" ? "Measuring..." : "Calibrate 1 m"}
                                    </button>
                                    <label className="nv-check">
                                        <input type="checkbox" checked={applyAll} onChange={(e) => setApplyAll(e.target.checked)} />
                                        use for all scanners
                                    </label>
                                </li>
                                <li>
                                    Step back to a measured distance:
                                    <input className="nv-num" type="number" min="2" step="0.5" value={knownM} onChange={(e) => setKnownM(e.target.value)} /> m
                                    <button type="button" className="nv-btn small" disabled={Boolean(busy) || !node} onClick={calibrateDistance}>
                                        {busy === "far" ? "Measuring..." : "Calibrate distance"}
                                    </button>
                                </li>
                            </ol>
                        </>
                    )}
                </section>

                {/* ---- scanners ---- */}
                <section className="nv-card">
                    <h2>Scanners</h2>
                    {live.nodes.length === 0 && <p className="nv-sub">No scanners yet. They appear here the first time they report.</p>}
                    {unplaced.length > 0 && <p className="nv-sub">{unplaced.length} not on the map yet: tap "Place", then tap the map where it's mounted.</p>}
                    <ul className="nv-nodes">
                        {live.nodes.map((n) => (
                            <li key={n.id}>
                                <span className={`live-dot ${n.online ? "live" : ""}`} />
                                <input defaultValue={n.name} aria-label={`name of ${n.id}`}
                                       onBlur={(e) => e.target.value !== n.name &&
                                           report(api(`nodes/${encodeURIComponent(n.id)}`, { method: "POST", body: { name: e.target.value } }), "Name saved.")} />
                                <small>{n.id}{n.placed ? ` · (${n.x}, ${n.y})` : " · not placed"}{Number.isFinite(n.txPower) ? ` · ${n.txPower} dBm@1m` : ""}</small>
                                <button type="button" className={`nv-btn small ${mode?.node === n.id ? "primary" : ""}`}
                                        onClick={() => setMode(mode?.node === n.id ? null : { kind: "place", node: n.id })}>
                                    {mode?.node === n.id ? "Tap the map..." : n.placed ? "Move" : "Place"}
                                </button>
                                <button type="button" className="nv-btn small danger"
                                        onClick={() => {
                                            if (confirmDelete !== n.id) return setConfirmDelete(n.id);
                                            setConfirmDelete("");
                                            report(api(`nodes/${encodeURIComponent(n.id)}`, { method: "DELETE" }), `Removed ${n.id}.`);
                                        }}>
                                    {confirmDelete === n.id ? "Sure?" : "Remove"}
                                </button>
                            </li>
                        ))}
                    </ul>
                </section>

                {floor && (
                    <div className="nv-map-col">
                        {mode && (
                            <p className="nv-banner">
                                {mode.kind === "place" ? `Tap where ${mode.node} is mounted.`
                                    : !mode.a ? "Tap the first end of something you've measured (e.g. a hallway)."
                                    : !mode.b ? "Now tap the other end." : "Enter the real length below."}
                            </p>
                        )}
                        <FloorMap floor={floor} rooms={floorRooms} onMapClick={onMapClick} className="indoor-map nv-setup-map">
                            <LiveTrackingLayer live={live} floor={floor} rings={tag?.id} />
                            {mode?.kind === "measure" && mode.a && (
                                <CircleMarker center={toLatLng(floor, ...mode.a)} radius={6} pathOptions={{ color: "#dc2626" }} />
                            )}
                            {mode?.kind === "measure" && mode.a && mode.b && (
                                <Polyline positions={[toLatLng(floor, ...mode.a), toLatLng(floor, ...mode.b)]} pathOptions={{ color: "#dc2626", weight: 4 }} />
                            )}
                        </FloorMap>
                    </div>
                )}

                <section className="nv-card">
                    <h2>Map scale</h2>
                    <p className="nv-sub">{model.pxPerMeter} map px per metre. Measure a hallway or room with a tape measure, then mark its two ends on the map.</p>
                    {mode?.kind === "measure" && mode.a && mode.b ? (
                        <div className="nv-row">
                            <input className="nv-num" type="number" min="0.5" step="0.1" placeholder="metres" value={measureM}
                                   onChange={(e) => setMeasureM(e.target.value)} />
                            <button type="button" className="nv-btn small primary" onClick={saveScale}>Save scale</button>
                            <button type="button" className="nv-btn small" onClick={() => setMode(null)}>Cancel</button>
                        </div>
                    ) : (
                        <button type="button" className="nv-btn small" onClick={() => setMode(mode?.kind === "measure" ? null : { kind: "measure" })}>
                            {mode?.kind === "measure" ? "Cancel" : "Measure on map"}
                        </button>
                    )}
                </section>

                <p className="nv-foot"><Link to="/live">Live view</Link> · <Link to="/maps">Directions</Link></p>
            </main>
        </>
    );
}

export default Setup;
