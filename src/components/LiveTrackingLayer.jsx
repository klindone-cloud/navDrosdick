import { Fragment } from "react";
import { Circle, CircleMarker, Tooltip } from "react-leaflet";
import { toLatLng } from "./FloorMap";

// Draws the ESP32 scanners and tracked tags on a FloorMap.
//   showNodes   scanner dots (green = online)
//   rings       for one tag id: a circle around every scanner at the
//               distance it estimates (shows what the position is built from)
//   positions   optional {tagId: {x, y}} overrides, e.g. snapped to the hallway
//   meTag       this phone's tag, drawn as the "you" dot
function LiveTrackingLayer({ live, floor, showNodes = true, rings, positions, meTag, labels = true }) {
    const pxPerMeter = live.model?.pxPerMeter ?? 13;
    const ringTag = rings ? live.tags.find((t) => t.id === rings) : null;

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

            {live.tags
                .filter((t) => t.floor === floor.level && t.x !== null)
                .map((t) => {
                    const p = positions?.[t.id] ?? t;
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
