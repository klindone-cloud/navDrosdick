import { useEffect, useRef, useState } from "react";
import NavBar from "../components/NavBar";
import "../css/nav.css";

const WINDOW_MS = 4000;  // smoothing window
const HISTORY_MS = 30000;

const median = (a) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    return s[s.length >> 1];
};

// Can this browser measure BLE signal strength from the NAVNODE beacons, and
// how good is it? Shows raw vs smoothed RSSI, update rate and a 30 s history.
function BleTest() {
    const [log, setLog] = useState([]);
    const [mode, setMode] = useState("");
    const samples = useRef({}); // name -> [{t, rssi}]
    const [, setTick] = useState(0);

    const say = (msg) => setLog((l) => [`${new Date().toLocaleTimeString()}  ${msg}`, ...l].slice(0, 30));

    useEffect(() => {
        const id = setInterval(() => setTick((t) => t + 1), 500);
        return () => clearInterval(id);
    }, []);

    function onAdvert(e) {
        const name = e.device?.name ?? e.name ?? "";
        if (!name.startsWith("NAVNODE") || !Number.isFinite(e.rssi)) return;
        const now = Date.now();
        const list = samples.current[name] ?? (samples.current[name] = []);
        list.push({ t: now, rssi: e.rssi });
        while (list.length && now - list[0].t > HISTORY_MS) list.shift();
    }

    const bt = typeof navigator !== "undefined" ? navigator.bluetooth : undefined;
    const support = {
        bluetooth: Boolean(bt),
        requestLEScan: Boolean(bt?.requestLEScan),
        watchAdvertisements: typeof window.BluetoothDevice !== "undefined" && "watchAdvertisements" in window.BluetoothDevice.prototype,
        secure: window.isSecureContext,
    };

    async function scanAll() {
        try {
            bt.addEventListener("advertisementreceived", onAdvert);
            await bt.requestLEScan({ filters: [{ namePrefix: "NAVNODE" }], keepRepeatedDevices: true });
            setMode("scan all");
            say("requestLEScan started");
        } catch (err) {
            say(`requestLEScan failed: ${err.name}: ${err.message}`);
        }
    }

    async function watchOne() {
        try {
            const device = await bt.requestDevice({ filters: [{ namePrefix: "NAVNODE" }] });
            device.addEventListener("advertisementreceived", onAdvert);
            await device.watchAdvertisements();
            setMode((m) => m || "pick one");
            say(`watching ${device.name}`);
        } catch (err) {
            say(`watchAdvertisements failed: ${err.name}: ${err.message}`);
        }
    }

    const now = Date.now();
    const rows = Object.entries(samples.current).sort(([a], [b]) => a.localeCompare(b)).map(([name, list]) => {
        const recent = list.filter((s) => now - s.t <= WINDOW_MS).map((s) => s.rssi);
        const last = list.at(-1);
        return {
            name, list,
            raw: last?.rssi,
            smooth: median(recent),
            rate: (recent.length / (WINDOW_MS / 1000)).toFixed(1),
            age: last ? ((now - last.t) / 1000).toFixed(1) : "-",
            spread: recent.length ? Math.max(...recent) - Math.min(...recent) : 0,
        };
    });

    return (
        <>
            <NavBar />
            <main className="nv-page" style={{ maxWidth: 640, margin: "0 auto" }}>
                <h1>Phone Bluetooth test</h1>
                <section className="nv-card">
                    <p className="nv-sub">
                        {Object.entries(support).map(([k, v]) => `${v ? "✅" : "❌"} ${k}`).join("   ")}
                    </p>
                    <div className="nv-row" style={{ marginTop: 8 }}>
                        <button type="button" className="nv-btn" disabled={!support.requestLEScan} onClick={scanAll}>Scan all nodes</button>
                        <button type="button" className="nv-btn" disabled={!support.bluetooth} onClick={watchOne}>Pick one node</button>
                    </div>
                    {mode && <p className="nv-sub">Mode: {mode}</p>}
                </section>

                {rows.length === 0 && <p className="nv-sub">No nodes heard yet.</p>}
                {rows.map((r) => (
                    <section key={r.name} className="nv-card">
                        <h2>{r.name}</h2>
                        <div className="nv-readout">
                            <div><span className="nv-big">{r.smooth ?? "-"}</span><small>smoothed dBm (4 s median)</small></div>
                            <div><span className="nv-big">{r.rate}</span><small>updates / sec</small></div>
                        </div>
                        <p className="nv-sub">raw {r.raw} dBm · last update {r.age} s ago · jitter ±{Math.round(r.spread / 2)} dB</p>
                        <svg viewBox="0 0 300 80" width="100%" height="80" style={{ background: "#f8fafc", borderRadius: 8 }}>
                            {/* -30 dBm at top, -100 at bottom; last 30 s */}
                            <polyline fill="none" stroke="#2563eb" strokeWidth="2"
                                      points={r.list.map((s) => `${300 - ((now - s.t) / HISTORY_MS) * 300},${((-30 - s.rssi) / 70) * 80}`).join(" ")} />
                        </svg>
                    </section>
                ))}

                <section className="nv-card">
                    <h2>Log</h2>
                    <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{log.join("\n")}</pre>
                </section>
            </main>
        </>
    );
}

export default BleTest;
