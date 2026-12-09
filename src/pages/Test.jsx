import { useEffect, useMemo, useState } from "react";

import NavBar from "../components/NavBar";
import LightStrip from "../components/LightStrip";
import useLiveTracking from "../live/useLiveTracking";
import { api, apiUrl, getMyTag } from "../live/tracker";
import { DEMO_ZONES } from "../data/demoZones";

import "../css/maps.css";
import "../css/nav.css";

// Trial logger for the final testing plan (booth laptop or a phone):
//   Goal 1  standing trials (10 s, zone at the end) + boundary crossings
//           (press when you cross the tape; the Pi times the zone change)
//   Goal 2  onboarding times read off the screen recordings
//   Goal 3  20 light commands over Wi-Fi, round trip timed by the Pi
// Everything is stored on the Pi (tests.json) and exports as CSV.
const LIGHT_CMDS = ["route 1", "zone 1", "zone 2", "zone 3", "zone 4", "arrived", "clear"];
const pct = (x) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);
const Verdict = ({ pass }) => (pass === null || pass === undefined ? <span>not enough data</span>
    : pass ? <span className="pass">PASS</span> : <span className="fail">FAIL</span>);

export default function Test() {
    const live = useLiveTracking();
    const [tag, setTag] = useState(() => localStorage.getItem("navTestTag") || getMyTag());
    const [report, setReport] = useState(null);
    const [msg, setMsg] = useState("");
    const [busy, setBusy] = useState("");
    const [ob, setOb] = useState({ seconds: "", help: false, note: "" });

    const placed = live.nodes.filter((n) => n.placed && n.floor === 1)
        .sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    const zoneNode = (k) => placed.find((n) => n.order === k) ?? null;
    const tags = live.tags;
    const me = tags.find((t) => t.id === tag) ?? null;
    const zoneK = me?.zone ? placed.find((n) => n.id === me.zone)?.order ?? null : null;

    useEffect(() => { if (tag) localStorage.setItem("navTestTag", tag); }, [tag]);
    // default to this phone's own tag once the Pi has identified it
    useEffect(() => {
        const mine = getMyTag();
        if (!tag && mine && tags.some((t) => t.id === mine)) setTag(mine);
        else if (!tag && tags.length === 1) setTag(tags[0].id);
    }, [tags.length]); // eslint-disable-line react-hooks/exhaustive-deps

    async function refresh() {
        try { setReport(await api("test/report")); } catch (e) { setMsg(e.message); }
    }
    useEffect(() => {
        refresh();
        const t = setInterval(refresh, 1500);
        return () => clearInterval(t);
    }, []);

    async function post(path, body, note) {
        try {
            await api(path, { method: "POST", body });
            if (note) setMsg(note);
            refresh();
        } catch (e) { setMsg(e.message); }
    }

    // put a scanner at a zone spot (and take any other scanner off that spot)
    async function assign(nodeId, k) {
        const z = DEMO_ZONES.find((d) => d.zone === k);
        for (const n of live.nodes.filter((n) => n.order === k && n.id !== nodeId)) {
            await api(`nodes/${n.id}`, { method: "POST", body: { x: null, y: null, order: null } }).catch(() => {});
        }
        await post(`nodes/${nodeId}`, { name: z.name, floor: 1, x: z.x, y: z.y, order: k }, `${nodeId} is now ${z.name}`);
    }

    const unplace = (nodeId) => post(`nodes/${nodeId}`, { x: null, y: null, order: null }, `${nodeId} taken off the map`);

    const crossTo = (k) => {
        const n = zoneNode(k);
        if (!tag || !n) return setMsg("pick a tag and place scanners first");
        post("test/cross", { tag, to: n.id, from: me?.zone ?? null }, `crossing into zone ${k} marked at ${new Date().toLocaleTimeString()}`);
    };
    const stand = (k) => {
        const n = zoneNode(k);
        if (!tag || !n) return setMsg("pick a tag and place scanners first");
        post("test/stand", { tag, expected: n.id }, `standing trial in zone ${k}: hold still for 10 s`);
    };

    // keys 1-4 on the booth laptop = "just crossed into zone k"
    useEffect(() => {
        const onKey = (e) => {
            if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
            const k = Number(e.key);
            if (k >= 1 && k <= 4) crossTo(k);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    async function runLights(n = 20) {
        setBusy("lights");
        for (let i = 0; i < n; i++) {
            const cmd = LIGHT_CMDS[i % LIGHT_CMDS.length];
            setMsg(`light command ${i + 1}/${n}: ${cmd}`);
            await api("lights/send", { method: "POST", body: { cmd, source: "test" } }).catch(() => {});
            await new Promise((r) => setTimeout(r, 1000));
        }
        setBusy("");
        setMsg(`sent ${n} light commands`);
        refresh();
    }

    const r = report;
    const nameOf = (id) => live.nodes.find((n) => n.id === id)?.name ?? id ?? "–";
    const recent = useMemo(() => {
        if (!r) return [];
        const t = r.trials;
        return [...t.stand.map((x) => ({ ...x, kind: "stand" })), ...t.cross.map((x) => ({ ...x, kind: "cross" }))]
            .sort((a, b) => b.t - a.t).slice(0, 12);
    }, [r]);

    return (
        <>
            <NavBar />
            <main className="nv-page nv-test">
                <header className="nv-header">
                    <div>
                        <h1>Final demo trials</h1>
                        <p className="nv-sub">Tracking: {live.tracking ?? "–"} · {live.status} · results are saved on the Pi</p>
                    </div>
                    <a className="nv-btn" href={apiUrl("test/csv")}>Download CSV</a>
                </header>
                {msg && <p className="nv-card">{msg}</p>}

                <section className="nv-card">
                    <h2>Scanners → zones</h2>
                    <p className="nv-sub">Assign each board to the zone it's mounted in. Hold the phone next to a board: the one that hears it loudest is that board.</p>
                    <table>
                        <thead><tr><th>Board</th><th>Online</th><th>Hears {tag || "tag"}</th><th>Zone</th></tr></thead>
                        <tbody>
                            {live.nodes.map((n) => {
                                const h = me?.heardBy?.find((x) => x.node === n.id);
                                return (
                                    <tr key={n.id}>
                                        <td>{n.id}</td>
                                        <td>{n.online ? "yes" : "no"}</td>
                                        <td>{h ? `${h.rssi} dBm (${h.n})` : "–"}</td>
                                        <td>
                                            <select value={n.placed ? n.order ?? "?" : "0"}
                                                    onChange={(e) => e.target.value === "0" ? unplace(n.id) : assign(n.id, Number(e.target.value))}>
                                                {n.placed && n.order == null && <option value="?">on map, no zone (counts as a zone!)</option>}
                                                <option value="0">not used</option>
                                                {DEMO_ZONES.map((z) => <option key={z.zone} value={z.zone}>{z.name}</option>)}
                                            </select>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    <label className="nv-field">Phone / tag being tested
                        <select value={tag} onChange={(e) => setTag(e.target.value)}>
                            <option value="">choose</option>
                            {tags.map((t) => <option key={t.id} value={t.id}>{t.id}</option>)}
                        </select>
                    </label>
                </section>

                <section className="nv-card">
                    <h2>Goal 1: live zone tracking</h2>
                    <p className="nv-big-zone">{me ? (me.zoneName ?? "no zone yet") : "tag not heard"}</p>
                    <h3>Standing trials (accuracy)</h3>
                    <p className="nv-sub">Stand at a marked spot, tap the zone you're in, hold still 10 s.</p>
                    <div className="nv-zone-buttons">
                        {[1, 2, 3, 4].map((k) => <button key={k} type="button" onClick={() => stand(k)}>In zone {k}</button>)}
                    </div>
                    <h3>Crossings (update time)</h3>
                    <p className="nv-sub">Tap (or press <kbd>{"1"}</kbd>–<kbd>{"4"}</kbd> on the laptop) the moment you step over the tape into that zone.</p>
                    <div className="nv-zone-buttons">
                        {[1, 2, 3, 4].map((k) => (
                            <button key={k} type="button" className={zoneK === k ? "current" : ""} onClick={() => crossTo(k)}>Into zone {k}</button>
                        ))}
                    </div>
                    {r && (
                        <p>
                            Standing: {r.g1.standing.correct}/{r.g1.standing.n} correct ({pct(r.g1.standing.rate)}, need 90%) ·
                            {" "}Crossings: {r.g1.crossings.within2s}/{r.g1.crossings.n} within 2 s ({pct(r.g1.crossings.rate)}, need 90%),
                            median {r.g1.crossings.medianMs ?? "–"} ms{r.g1.crossings.pending ? ` · ${r.g1.crossings.pending} settling` : ""}
                            {" "}→ <Verdict pass={r.g1.pass} />
                        </p>
                    )}
                    {r && Object.keys(r.g1.standing.byZone).length > 0 && (
                        <p className="nv-sub">Per zone: {Object.entries(r.g1.standing.byZone).map(([z, v]) => `${nameOf(z)} ${v.ok}/${v.n}`).join(" · ")}</p>
                    )}
                    <table>
                        <thead><tr><th>Trial</th><th>Expected</th><th>Reported / time</th><th></th></tr></thead>
                        <tbody>
                            {r?.running.map((x) => <tr key={x.id}><td>standing…</td><td>{nameOf(x.expected)}</td><td>{Math.max(0, Math.ceil((x.until - Date.now()) / 1000))} s left</td><td /></tr>)}
                            {recent.map((x) => (
                                <tr key={x.id}>
                                    <td>{x.kind === "stand" ? "standing" : "crossing"}</td>
                                    <td>{nameOf(x.kind === "stand" ? x.expected : x.to)}</td>
                                    <td>{x.kind === "stand" ? nameOf(x.reported) : x.ok === null ? "settling…" : x.latencyMs === null ? "no change" : `${Math.max(0, x.latencyMs)} ms`}</td>
                                    <td className={x.ok ? "pass" : x.ok === false ? "fail" : ""}>
                                        {x.ok === null ? "" : x.ok ? "✓" : "✗"}{" "}
                                        <button type="button" className="nv-btn small" onClick={() => post("test/remove", { id: x.id })}>undo</button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </section>

                <section className="nv-card">
                    <h2>Zone tuning (live, no redeploy)</h2>
                    <p className="nv-sub">Window: how many ms of readings are averaged. Margin: how many dB louder the new zone must be.
                        Hold: how long it must stay louder. Skip ×: extra hold for jumping over a zone (1 = none).</p>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
                        {[["zoneWindowMs", "Window ms"], ["zoneHystDb", "Margin dB"], ["zoneDwellMs", "Hold ms"], ["zoneSkipFactor", "Skip ×"]].map(([k, label]) => (
                            <label key={k} className="nv-field">{label}
                                <input type="number" defaultValue={live.model?.[k] ?? ""} key={`${k}${live.model?.[k]}`}
                                       onBlur={(e) => e.target.value !== "" && post("model", { [k]: Number(e.target.value) }, `${label} set to ${e.target.value}`)} />
                            </label>
                        ))}
                    </div>
                    <p className="nv-sub">Now: window {live.model?.zoneWindowMs} ms · margin {live.model?.zoneHystDb} dB · hold {live.model?.zoneDwellMs} ms · skip ×{live.model?.zoneSkipFactor}</p>
                </section>

                <section className="nv-card">
                    <h2>Goal 3: lights over Wi-Fi</h2>
                    <LightStrip lights={live.lights} />
                    <button type="button" className="nv-btn primary" disabled={busy === "lights"} onClick={() => runLights(20)}>
                        {busy === "lights" ? "Sending…" : "Send 20 commands"}
                    </button>
                    {r && (
                        <p>{r.g3.ok}/{r.g3.n} worked within 500 ms · median {r.g3.medianMs ?? "–"} ms · max {r.g3.maxMs ?? "–"} ms → <Verdict pass={r.g3.pass} /></p>
                    )}
                </section>

                <section className="nv-card">
                    <h2>Goal 2: one-scan onboarding</h2>
                    <p className="nv-sub">From each screen recording: seconds from scanning the QR code to directions on screen.</p>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                        <input type="number" step="0.1" placeholder="seconds" value={ob.seconds} style={{ width: 100 }}
                               onChange={(e) => setOb({ ...ob, seconds: e.target.value })} />
                        <label><input type="checkbox" checked={ob.help} onChange={(e) => setOb({ ...ob, help: e.target.checked })} /> needed help</label>
                        <input placeholder="note (e.g. opened Settings > Wi-Fi)" value={ob.note} onChange={(e) => setOb({ ...ob, note: e.target.value })} />
                        <button type="button" className="nv-btn small" onClick={() => { post("test/onboard", ob, "onboarding trial added"); setOb({ seconds: "", help: false, note: "" }); }}>Add</button>
                    </div>
                    {r && <p>{r.g2.worked}/{r.g2.n} worked without help · median {r.g2.medianS ?? "–"} s → <Verdict pass={r.g2.pass} /></p>}
                </section>

                <section className="nv-card">
                    <h2>Reset</h2>
                    <p className="nv-sub">Clears the saved trials (download the CSV first).</p>
                    {["stand", "cross", "lights", "onboard"].map((k) => (
                        <button key={k} type="button" className="nv-btn small" onClick={() => window.confirm(`Clear all ${k} trials?`) && post("test/clear", { kind: k }, `cleared ${k}`)}>Clear {k}</button>
                    ))}
                </section>
            </main>
        </>
    );
}
