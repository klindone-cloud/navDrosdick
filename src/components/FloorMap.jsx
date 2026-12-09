import { useEffect, useMemo } from "react";
import L from "leaflet";
import { ImageOverlay, MapContainer, Polygon, Polyline, CircleMarker, Tooltip, useMap, useMapEvents } from "react-leaflet";
import { roomColor } from "../data/building";
import "leaflet/dist/leaflet.css";

// Map pixels (x right, y down, like the floor plan image) -> Leaflet CRS.Simple
export const toLatLng = (floor, x, y) => [floor.height - y, x];

// the floor plan images have wide white margins; start zoomed to the building
const CONTENT = { minX: 140, minY: 25, maxX: 1545, maxY: 870 }; // map px, all Drosdick plans

function FitBounds({ floor, bounds }) {
    const map = useMap();
    useEffect(() => {
        map.setMaxBounds(L.latLngBounds(bounds).pad(0.15));
        const sx = floor.width / 1600, sy = floor.height / 1000;
        map.fitBounds([toLatLng(floor, CONTENT.minX * sx, CONTENT.maxY * sy), toLatLng(floor, CONTENT.maxX * sx, CONTENT.minY * sy)]);
    }, [map, bounds]); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
}

// ensure the map knows its size after layout changes (mobile panels opening)
function SizeWatcher() {
    const map = useMap();
    useEffect(() => {
        const ro = new ResizeObserver(() => map.invalidateSize());
        ro.observe(map.getContainer());
        return () => ro.disconnect();
    }, [map]);
    return null;
}

function ClickHandler({ floor, onMapClick }) {
    useMapEvents({
        click(e) {
            const x = Math.round(e.latlng.lng);
            const y = Math.round(floor.height - e.latlng.lat);
            if (new URLSearchParams(window.location.search).has("debug")) console.log(`map point: [${x}, ${y}]`);
            onMapClick?.(x, y);
        },
    });
    return null;
}

// Draws the routing graph (?debug=1) so it can be checked against the plan.
export function GraphOverlay({ graph, floor }) {
    if (!graph) return null;
    return (
        <>
            {graph.edges.map((e) => {
                const a = graph.nodes.get(e.a), b = graph.nodes.get(e.b);
                return <Polyline key={`${e.a}-${e.b}`} positions={[toLatLng(floor, a.x, a.y), toLatLng(floor, b.x, b.y)]}
                                 pathOptions={{ color: "#16a34a", weight: 3, dashArray: "4 6" }} interactive={false} />;
            })}
            {Object.entries(graph.doors).map(([k, d]) => (
                <CircleMarker key={k} center={toLatLng(floor, d.x, d.y)} radius={4}
                              pathOptions={{ color: "#ea580c", fillOpacity: 1 }}>
                    <Tooltip>{k}</Tooltip>
                </CircleMarker>
            ))}
        </>
    );
}

export default function FloorMap({
    floor, rooms = [], selectedRoomId, highlightRoomIds, hiddenCategories, onRoomClick, onMapClick,
    className = "indoor-map", roomClassName, children,
}) {
    const bounds = useMemo(() => [[0, 0], [floor.height, floor.width]], [floor.height, floor.width]);

    return (
        <MapContainer
            crs={L.CRS.Simple}
            bounds={bounds}
            minZoom={-2}
            maxZoom={3}
            zoomSnap={0.25}
            maxBoundsViscosity={0.8}
            className={className}
            attributionControl={false}
        >
            <FitBounds floor={floor} bounds={bounds} />
            <SizeWatcher />
            <ClickHandler floor={floor} onMapClick={onMapClick} />
            <ImageOverlay key={`img-${floor.id}`} url={floor.imageUrl} bounds={bounds} />

            {rooms.map((room) => {
                const selected = room.id === selectedRoomId;
                const highlighted = highlightRoomIds?.has(room.id);
                if (!selected && !highlighted && hiddenCategories?.has(room.category)) return null;
                const color = roomColor(room.category);
                return (
                    <Polygon
                        key={`${floor.id}-${room.id}-${selected}`}
                        positions={room.polygon.map(([x, y]) => toLatLng(floor, x, y))}
                        className={roomClassName}
                        pathOptions={{
                            color: selected ? "#1d4ed8" : color,
                            weight: selected ? 4 : 1.5,
                            fillColor: selected ? "#3b82f6" : color,
                            fillOpacity: selected ? 0.45 : highlighted ? 0.35 : 0.18,
                        }}
                        eventHandlers={onRoomClick ? { click: (e) => { L.DomEvent.stopPropagation(e); onRoomClick(room); } } : undefined}
                    >
                        <Tooltip sticky direction="top">
                            {room.name}{room.roomNumber && room.roomNumber !== room.name ? ` · ${room.roomNumber}` : ""}
                        </Tooltip>
                    </Polygon>
                );
            })}

            {children}
        </MapContainer>
    );
}
