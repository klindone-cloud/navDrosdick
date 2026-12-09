// Final-demo helpers for server.mjs:
//   phones  - track an iPhone by its own Wi-Fi packets (no tag). The phone's
//             page asks /api/whoami; we look its IP up in the Pi's ARP table to
//             get its Wi-Fi MAC, and scanners in "mode wifi" report the RSSI of
//             every MAC they hear. Readings for that MAC become tag PHONE-xxxx.
//   lights  - the ESP32 light controller registers over Wi-Fi; the Pi sends it
//             route commands over HTTP and times the round trip (Goal 3).
//   tests   - the Goal 1/2/3 trial logger behind /test, saved to tests.json.

import fs from "node:fs";
import http from "node:http";
import { execFileSync } from "node:child_process";

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
export const normMac = (m) => {
    const hex = String(m ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
    return hex.length === 12 ? hex.match(/../g).join(":") : null;
};

// ---------- phones ----------

function arpLookup(ip) {
    const files = ["/proc/net/arp"];
    for (const f of files) {
        try {
            for (const line of fs.readFileSync(f, "utf8").split("\n").slice(1)) {
                const cols = line.trim().split(/\s+/);
                if (cols[0] === ip && MAC_RE.test(cols[3]) && cols[3] !== "00:00:00:00:00:00") return cols[3];
            }
        } catch { /* not Linux */ }
    }
    // NetworkManager's hotspot keeps DHCP leases here: "<expiry> <mac> <ip> <name> <id>"
    try {
        for (const f of fs.readdirSync("/var/lib/NetworkManager").filter((n) => n.endsWith(".leases"))) {
            for (const line of fs.readFileSync(`/var/lib/NetworkManager/${f}`, "utf8").split("\n")) {
                const cols = line.trim().split(/\s+/);
                if (cols[2] === ip && MAC_RE.test(cols[1])) return cols[1];
            }
        }
    } catch { /* no leases readable */ }
    // Windows laptop running the tracker (e.g. over Mobile Hotspot): `arp -a`
    if (process.platform === "win32") {
        try {
            for (const line of execFileSync("arp", ["-a"], { encoding: "utf8", timeout: 2000 }).split("\n")) {
                const cols = line.trim().split(/\s+/);
                if (cols[0] === ip && /^([0-9a-f]{2}-){5}[0-9a-f]{2}$/i.test(cols[1])) return cols[1].replace(/-/g, ":").toLowerCase();
            }
        } catch { /* no arp */ }
    }
    return null;
}

export function createPhones() {
    const byMac = new Map();     // mac -> {tag, ip, t}
    const unknown = new Map();   // mac -> {t, nodes: {node: rssi}}

    const tagFor = (mac) => `PHONE-${mac.slice(-5).replace(":", "").toUpperCase()}`;

    function register(mac, ip = null) {
        mac = normMac(mac);
        if (!mac) return null;
        const entry = byMac.get(mac) ?? { tag: tagFor(mac) };
        Object.assign(entry, { ip, t: Date.now() });
        byMac.set(mac, entry);
        unknown.delete(mac);
        return { mac, tag: entry.tag };
    }

    function whoami(rawIp) {
        const ip = String(rawIp ?? "").replace(/^::ffff:/, "");
        const mac = arpLookup(ip);
        if (!mac) return { ok: false, ip, error: "MAC not found (only works on the Pi's own Wi-Fi)" };
        return { ok: true, ip, ...register(mac, ip) };
    }

    // scanner tag "MAC:aabbccddeeff" -> PHONE-xxxx, or null if it's not a phone we know
    function tagForReading(nodeId, rawTag, rssi) {
        const mac = normMac(rawTag.slice(4));
        if (!mac) return null;
        const known = byMac.get(mac);
        if (known) return known.tag;
        const u = unknown.get(mac) ?? { t: 0, nodes: {} };
        u.t = Date.now();
        u.nodes[nodeId] = rssi;
        unknown.set(mac, u);
        if (unknown.size > 200) unknown.delete(unknown.keys().next().value);
        return null;
    }

    function list() {
        const now = Date.now();
        return {
            phones: [...byMac].map(([mac, p]) => ({ mac, ...p })),
            unknownMacs: [...unknown].filter(([, u]) => now - u.t < 15000)
                .map(([mac, u]) => ({ mac, ageMs: now - u.t, nodes: u.nodes })),
        };
    }

    return { whoami, register, tagForReading, list };
}

// ---------- light controller ----------

// one destination route for the demo: entrance -> first-floor restrooms
export const LIGHT_ROUTES = { "181": 1, "182": 1, "Men's Restroom": 1, "Women's Restroom": 1 };
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

export function createLights(log) {
    let ctl = null;            // {id, ip, leds, strip, t}
    let seq = 0;
    const state = { mode: "off", route: null, zone: null, since: Date.now(), last: null };
    let follow = null;         // {tag, room, lastZone}

    function hello(body, ip) {
        ctl = { id: String(body.id ?? "L1").slice(0, 24), ip: String(body.ip || ip).replace(/^::ffff:/, ""),
                port: Number(body.port) || 80, leds: Number(body.leds) || null, strip: Boolean(body.strip), t: Date.now() };
        return { ok: true, seq };
    }

    function apply(cmd) {
        const [verb, arg] = cmd.split(" ");
        state.since = Date.now();
        if (verb === "route") Object.assign(state, { mode: "route", route: Number(arg), zone: null });
        else if (verb === "zone") Object.assign(state, { mode: "zone", zone: Number(arg) });
        else if (verb === "arrived") Object.assign(state, { mode: "arrived" });
        else Object.assign(state, { mode: "off", route: null, zone: null });
    }

    // sends one command; resolves {ok, rttMs, cmd, seq, simulated}
    function send(cmd, source = "manual") {
        apply(cmd);
        const n = ++seq;
        const online = ctl && Date.now() - ctl.t < 15000;
        if (!online) {
            const r = { ok: false, simulated: true, cmd, seq: n, rttMs: null, t: Date.now(), source, error: "no light controller online" };
            state.last = r;
            log?.(r);
            return Promise.resolve(r);
        }
        const t0 = process.hrtime.bigint();
        return new Promise((resolve) => {
            const req = http.get({ host: ctl.ip, port: ctl.port, path: `/cmd?c=${encodeURIComponent(cmd)}&seq=${n}`, agent, timeout: 1500 }, (res) => {
                let body = "";
                res.on("data", (c) => (body += c));
                res.on("end", () => {
                    const rttMs = Number(process.hrtime.bigint() - t0) / 1e6;
                    let reply = {};
                    try { reply = JSON.parse(body); } catch { /* keep empty */ }
                    const ok = res.statusCode === 200 && reply.ok === true && Number(reply.seq) === n;
                    finish({ ok, rttMs: Math.round(rttMs * 10) / 10, espMs: reply.ms ?? null });
                });
            });
            req.on("timeout", () => req.destroy(new Error("timeout")));
            req.on("error", (err) => finish({ ok: false, rttMs: null, error: err.message }));
            let done = false;
            function finish(extra) {
                if (done) return;
                done = true;
                const r = { cmd, seq: n, t: Date.now(), source, simulated: false, ...extra };
                state.last = r;
                log?.(r);
                resolve(r);
            }
        });
    }

    // called every tick: the lights follow whoever is navigating to a lit route
    const routeOf = (v) => LIGHT_ROUTES[v.roomNumber] ?? LIGHT_ROUTES[v.room] ?? LIGHT_ROUTES[v.roomName] ?? null;
    function follow_(navs, zoneIndexOf, zoneCount = 4) {
        const nav = [...navs.values()].filter(routeOf).sort((a, b) => b.started - a.started)[0];
        if (!nav) {
            if (follow) { follow = null; send("clear", "auto"); }
            return;
        }
        const route = routeOf(nav);
        if (!follow || follow.tag !== nav.tag || follow.room !== nav.room) {
            follow = { tag: nav.tag, room: nav.room, lastZone: null };
            send(`route ${route}`, "auto");
            return;
        }
        const z = zoneIndexOf(nav.tag); // 1-based, null if unknown
        if (z && z !== follow.lastZone) {
            follow.lastZone = z;
            send(z >= zoneCount ? "arrived" : `zone ${z}`, "auto");
        }
    }

    function info() {
        const online = Boolean(ctl && Date.now() - ctl.t < 15000);
        return { controller: ctl ? { ...ctl, online } : null, ...state };
    }

    return { hello, send, follow: follow_, info };
}

// ---------- trial logger ----------

export function createTests(file, tracker) {
    let data = { stand: [], cross: [], lights: [], onboard: [] };
    try { data = { ...data, ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { /* first run */ }
    let saveTimer = null;
    const save = () => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            try { fs.writeFileSync(file, JSON.stringify(data, null, 1)); } catch (err) { console.error(`tests: ${err.message}`); }
        }, 300);
    };
    const running = new Map();

    // Goal 1 accuracy: stand still 10 s, record the zone reported at the end
    function stand({ tag, expected, seconds = 10, note = "" }) {
        if (!tag || !expected) return { ok: false, error: "tag and expected zone required" };
        const id = `S${Date.now()}`;
        const samples = [];
        const timer = setInterval(() => samples.push(tracker().zoneOf(tag)), 500);
        running.set(id, { kind: "stand", tag, expected, until: Date.now() + seconds * 1000 });
        setTimeout(() => {
            clearInterval(timer);
            running.delete(id);
            const reported = tracker().zoneOf(tag);
            const share = samples.length ? samples.filter((z) => z === expected).length / samples.length : 0;
            data.stand.push({ id, t: Date.now(), tag, expected, reported, ok: reported === expected,
                              shareCorrect: Math.round(share * 100) / 100, note });
            save();
        }, seconds * 1000);
        return { ok: true, id, seconds };
    }

    // Goal 1 update time: the laptop key press marks the crossing
    function cross({ tag, to, from = null, note = "" }) {
        if (!tag || !to) return { ok: false, error: "tag and to-zone required" };
        const t = Date.now();
        const trial = { id: `C${t}`, t, tag, from, to, note, latencyMs: null, ok: null };
        data.cross.push(trial);
        save();
        setTimeout(settle, 10500);
        return { ok: true, id: trial.id };
    }

    // a crossing's update time: the first change into `to` from 3 s before the
    // key press to 10 s after it (a change before the press counts as 0 ms)
    function settle() {
        const now = Date.now();
        let changed = false;
        for (const c of data.cross) {
            if (c.ok !== null || now - c.t < 10000) continue;
            const ch = tracker().changes.find((z) => z.tag === c.tag && z.to === c.to && z.t >= c.t - 3000 && z.t <= c.t + 10000);
            c.latencyMs = ch ? ch.t - c.t : null;
            c.ok = Boolean(ch && ch.t - c.t <= 2000);
            if (!ch) c.note = (c.note ? c.note + "; " : "") + "no zone change within 10 s";
            changed = true;
        }
        if (changed) save();
    }

    function lights(r) {
        data.lights.push({ ...r, okWithin500: Boolean(r.ok && r.rttMs !== null && r.rttMs <= 500) });
        if (data.lights.length > 2000) data.lights.splice(0, 500);
        save();
    }

    function onboard({ seconds, help = false, note = "" }) {
        const s = Number(seconds);
        if (!Number.isFinite(s) || s <= 0) return { ok: false, error: "seconds required" };
        data.onboard.push({ id: `O${Date.now()}`, t: Date.now(), seconds: s, help: Boolean(help), note,
                            ok: !help });
        save();
        return { ok: true };
    }

    function clear(kind) {
        if (kind && kind in data) data[kind] = [];
        else data = { stand: [], cross: [], lights: [], onboard: [] };
        save();
        return { ok: true };
    }

    function remove(id) {
        for (const k of Object.keys(data)) data[k] = data[k].filter((r) => r.id !== id);
        save();
        return { ok: true };
    }

    const median = (a) => {
        if (!a.length) return null;
        const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };

    function report() {
        settle();
        const st = data.stand, cr = data.cross.filter((c) => c.ok !== null);
        const byZone = {};
        for (const s of st) {
            byZone[s.expected] ??= { n: 0, ok: 0 };
            byZone[s.expected].n++;
            byZone[s.expected].ok += s.ok ? 1 : 0;
        }
        const lat = cr.map((c) => (c.latencyMs === null ? Infinity : Math.max(0, c.latencyMs)));
        const li = data.lights.filter((l) => l.source === "test");
        const rtts = li.filter((l) => l.rttMs !== null).map((l) => l.rttMs);
        const ob = data.onboard;
        const g1acc = st.length ? st.filter((s) => s.ok).length / st.length : null;
        const g1upd = cr.length ? cr.filter((c) => c.ok).length / cr.length : null;
        return {
            g1: {
                standing: { n: st.length, correct: st.filter((s) => s.ok).length, rate: g1acc, byZone },
                crossings: { n: cr.length, within2s: cr.filter((c) => c.ok).length, rate: g1upd,
                             medianMs: median(lat.filter(Number.isFinite)), maxMs: lat.length ? Math.max(...lat) : null,
                             pending: data.cross.length - cr.length },
                pass: g1acc !== null && g1upd !== null ? g1acc >= 0.9 && g1upd >= 0.9 : null,
            },
            g2: {
                n: ob.length, worked: ob.filter((o) => o.ok).length, medianS: median(ob.map((o) => o.seconds)),
                pass: ob.length ? ob.filter((o) => o.ok).length >= Math.ceil(0.9 * ob.length) && median(ob.map((o) => o.seconds)) <= 10 : null,
            },
            g3: {
                n: li.length, ok: li.filter((l) => l.okWithin500).length, medianMs: median(rtts), maxMs: rtts.length ? Math.max(...rtts) : null,
                pass: li.length ? li.every((l) => l.okWithin500) : null,
            },
            running: [...running.entries()].map(([id, r]) => ({ id, ...r })),
            trials: data,
        };
    }

    function csv() {
        const rows = [["goal", "kind", "id", "time", "tag", "expected_or_cmd", "reported", "latency_ms", "pass", "note"]];
        const iso = (t) => new Date(t).toISOString();
        for (const s of data.stand) rows.push(["G1", "stand", s.id, iso(s.t), s.tag, s.expected, s.reported, "", s.ok, s.note]);
        for (const c of data.cross) rows.push(["G1", "cross", c.id, iso(c.t), c.tag, c.to, "", c.latencyMs ?? "", c.ok, c.note]);
        for (const o of data.onboard) rows.push(["G2", "onboard", o.id, iso(o.t), "", "", "", Math.round(o.seconds * 1000), o.ok, o.note || (o.help ? "needed help" : "")]);
        for (const l of data.lights) rows.push(["G3", `lights-${l.source}`, `L${l.seq}`, iso(l.t), "", l.cmd, l.ok ? "ok" : l.error ?? "fail", l.rttMs ?? "", l.okWithin500, l.simulated ? "simulated (no controller)" : ""]);
        return rows.map((r) => r.map((v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v).join(",")).join("\n") + "\n";
    }

    return { stand, cross, lights, onboard, clear, remove, report, csv };
}
