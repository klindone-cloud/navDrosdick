import { Fragment, useEffect, useRef, useState } from "react";
import { Circle, CircleMarker, Tooltip } from "react-leaflet";
import { toLatLng } from "./FloorMap";

// Draws the ESP32 scanners and tracked tags on a FloorMap.
//   showNodes   scanner dots (green = online)
//   rings       for one tag id: a circle around every scanner at the
//               distance it estimates (shows what the position is built from)
//   positions   optional {tagId: {x, y}} overrides, e.g. snapped to the hallway
//   meTag       this phone's tag, drawn as the "you" dot
const GLIDE_MS = 450; // positions arrive every 500 ms; glide between them instead of jumping

// Eases each tag's drawn position toward its latest position, so walking looks
// like smooth movement on the map rather than a hop every half second.
function useGlide(targets, glideMs = GLIDE_MS) {
    const shown = useRef({});  // id -> {x, y}
    const anim = useRef({});   // id -> {fromX, fromY, toX, toY, t0}
    const [, setFrame] = useState(0);
    const key = Object.entries(targets).map(([id, p]) => `${id}:${p.x},${p.y}`).join("|");

    useEffect(() => {
        const now = performance.now();
        for (const [id, p] of Object.entries(targets)) {
            const cur = shown.current[id];
            if (!cur) { shown.current[id] = { x: p.x, y: p.y }; continue; }
            const a = anim.current[id];
            if (a && a.toX === p.x && a.toY === p.y) continue;
            anim.current[id] = { fromX: cur.x, fromY: cur.y, toX: p.x, toY: p.y, t0: now };
        }
        for (const id of Object.keys(shown.current)) {
            if (!(id in targets)) { delete shown.current[id]; delete anim.current[id]; }
        }
        let raf;
        const step = () => {
            const t = performance.now();
            let moving = false;
            for (const [id, a] of Object.entries(anim.current)) {
                const f = Math.min(1, (t - a.t0) / glideMs);
                const e = f * (2 - f); // ease-out
                shown.current[id] = { x: a.fromX + (a.toX - a.fromX) * e, y: a.fromY + (a.toY - a.fromY) * e };
                if (f < 1) moving = true;
                else delete anim.current[id];
            }
            setFrame((n) => n + 1);
            if (moving) raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        return () => cancelAnimationFrame(raf);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    return shown.current;
}

function LiveTrackingLayer({ live, floor, showNodes = true, rings, positions, meTag, labels = true, glideMs }) {
    const pxPerMeter = live.model?.pxPerMeter ?? 13;
    const ringTag = rings ? live.tags.find((t) => t.id === rings) : null;
    const visible = live.tags.filter((t) => t.floor === floor.level && t.x !== null);
    const glided = useGlide(Object.fromEntries(visible.map((t) => {
        const p = positions?.[t.id] ?? t;
        return [t.id, { x: p.x, y: p.y }];
    })), glideMs);

    return (
        <>
            {ringTag?.heardBy.map((h) => {
                const node = live.nodes.find((n) => n.id === h.node);
                if (!node?.placed || node.floor !== floor.level) return null;
                return (
                    <Circle key={`ring-${h.node}`} center={toLatLng(floor, node.x, node.y)} radius={h.meters * pxPerMeter}
                            interactive={false}
                            pathOptions={{ color: "#7c3aed", weight: 2, dashArray: "6 6", fillOpacity: 0.04 }} />
                );
            })}

            {showNodes && live.nodes
                .filter((n) => n.placed && n.floor === floor.level)
                .map((n) => (
                    <CircleMarker
                        key={`node-${n.id}`}
                        center={toLatLng(floor, n.x, n.y)}
                        radius={7}
                        pathOptions={{ color: "#1f2937", weight: 2, fillColor: n.online ? "#22c55e" : "#9ca3af", fillOpacity: 1 }}
                    >
                        <Tooltip direction="top">{n.name || n.id} ({n.online ? "online" : "offline"})</Tooltip>
                    </CircleMarker>
                ))}

            {visible
                .map((t) => {
                    const p = glided[t.id] ?? positions?.[t.id] ?? t;
                    const me = t.id === meTag;
                    const color = me ? "#2563eb" : "#0f766e";
                    return (
                        <Fragment key={`tag-${t.id}`}>
                            {/* soft halo sized roughly to the uncertainty */}
                            <Circle center={toLatLng(floor, p.x, p.y)}
                                    radius={Math.min(Math.max(t.accuracyM, 1.5), 8) * pxPerMeter}
                                    interactive={false}
                                    pathOptions={{ stroke: false, fillColor: color, fillOpacity: 0.15 }} />
                            <CircleMarker center={toLatLng(floor, p.x, p.y)} radius={me ? 10 : 8}
                                          pathOptions={{ color: "#ffffff", weight: 3, fillColor: color, fillOpacity: 1 }}>
                                {labels && <Tooltip direction="top" offset={[0, -8]} permanent>{me ? "You" : t.id}</Tooltip>}
                            </CircleMarker>
                        </Fragment>
                    );
                })}
        </>
    );
}

export default LiveTrackingLayer;
