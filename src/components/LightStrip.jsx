import { useEffect, useRef, useState } from "react";

// On-screen copy of the hallway light strip. It runs the same pattern as the
// ESP32 light controller (tracking/esp32/lights/lights.ino) from the state the
// Pi streams, so the demo shows what the lights do even before they're built.
const LEDS = 48;
const ZONES = 4;

function frame(mode, zone, t) {
    const px = new Array(LEDS).fill("#0f172a");
    const seg = LEDS / ZONES;
    if (mode === "route" || mode === "zone") {
        const from = mode === "zone" && zone ? (zone - 1) * seg : 0;
        for (let i = from; i < LEDS; i++) px[i] = "#1e3a8a";
        if (mode === "zone") for (let i = from; i < Math.min(LEDS, from + seg); i++) px[i] = "#93c5fd";
        const span = LEDS - from;
        const head = from + (Math.floor((t * 32) / 1000) % (span + 6));
        for (let k = 0; k < 6; k++) {
            const i = head - k;
            if (i >= from && i < LEDS) px[i] = `rgba(96, 165, 250, ${1 - k * 0.14})`;
        }
    } else if (mode === "arrived") {
        const f = 0.5 - 0.5 * Math.cos((t / 1000) * 2 * Math.PI);
        px.fill(`rgba(34, 197, 94, ${0.25 + 0.75 * f})`);
    }
    return px;
}

export default function LightStrip({ lights, compact = false }) {
    const mode = lights?.mode ?? "off";
    const zone = lights?.zone ?? null;
    const since = useRef(performance.now());
    const key = `${mode}:${zone}:${lights?.since}`;
    const [, tick] = useState(0);

    useEffect(() => {
        since.current = performance.now();
    }, [key]);
    useEffect(() => {
        if (mode === "off") return;
        let raf;
        const loop = () => { tick((n) => n + 1); raf = requestAnimationFrame(loop); };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, [mode]);

    const ctl = lights?.controller;
    const last = lights?.last;
    const px = frame(mode, zone, performance.now() - since.current);
    const label = { off: "off", route: "showing the route", zone: `you're in zone ${zone}`, arrived: "arrived" }[mode] ?? mode;

    return (
        <div className={`nv-strip ${compact ? "compact" : ""}`}>
            <div className="nv-strip-leds" aria-label={`Hallway lights: ${label}`}>
                {px.map((c, i) => (
                    <span key={i} style={{ background: c, marginRight: (i + 1) % (LEDS / ZONES) === 0 && i < LEDS - 1 ? 6 : 0 }} />
                ))}
            </div>
            <div className="nv-strip-zones">
                {Array.from({ length: ZONES }, (_, i) => <span key={i}>Zone {i + 1}</span>)}
            </div>
            <p className="nv-sub">
                Hallway lights: <b>{label}</b>
                {ctl?.online
                    ? <> · controller {ctl.id} on Wi-Fi{last?.rttMs != null ? `, last command ${Math.round(last.rttMs)} ms` : ""}{last && !last.ok && !last.simulated ? " (failed)" : ""}</>
                    : <> · light controller offline, showing what it will do</>}
            </p>
        </div>
    );
}
