import { Fragment } from "react";
import { CircleMarker, Tooltip } from "react-leaflet";

// Draws the ESP32 scanners and every tracked tag on the Leaflet map.
// Positions from the server are y-down map pixels; Leaflet's CRS.Simple is
// y-up, so flip with mapHeight (same as createRooms.jsx does).
function LiveTrackingLayer({ live, floor, mapHeight, showNodes }) {
    const toLatLng = (x, y) => [mapHeight - y, x];

    return (
        <>
            {showNodes && live.nodes
                .filter((n) => n.floor === floor)
                .map((n) => (
                    <CircleMarker
                        key={`node-${n.id}`}
                        center={toLatLng(n.x, n.y)}
                        radius={6}
                        pathOptions={{
                            color: "#1f2937",
                            weight: 2,
                            fillColor: n.online ? "#22c55e" : "#9ca3af",
                            fillOpacity: 1,
                        }}
                    >
                        <Tooltip direction="top">
                            {n.id} · {n.name} ({n.online ? "online" : "offline"})
                        </Tooltip>
                    </CircleMarker>
                ))}

            {live.tags
                .filter((t) => t.floor === floor)
                .map((t) => (
                    <Fragment key={`tag-${t.id}`}>
                        {/* soft halo sized roughly to the uncertainty */}
                        <CircleMarker
                            center={toLatLng(t.x, t.y)}
                            radius={Math.min(10 + t.accuracyM * 3, 45)}
                            interactive={false}
                            pathOptions={{ stroke: false, fillColor: "#2563eb", fillOpacity: 0.15 }}
                        />
                        <CircleMarker
                            center={toLatLng(t.x, t.y)}
                            radius={9}
                            pathOptions={{ color: "#ffffff", weight: 3, fillColor: "#2563eb", fillOpacity: 1 }}
                        >
                            <Tooltip direction="top" permanent>{t.id}</Tooltip>
                        </CircleMarker>
                    </Fragment>
                ))}
        </>
    );
}

export default LiveTrackingLayer;
