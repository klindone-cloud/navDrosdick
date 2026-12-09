import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Polyline } from "react-leaflet";

import NavBar from "../components/NavBar";
import FloorMap, { toLatLng } from "../components/FloorMap";
import LiveTrackingLayer from "../components/LiveTrackingLayer";
import { roomAt } from "../data/building";
import { route } from "../data/routing";
import { useBuilding, useRouteGraph } from "../data/useBuilding";
import useLiveTracking from "../live/useLiveTracking";

import "../css/maps.css";
import "../css/nav.css";

// Read-only live view for the audience: every tracked tag, the scanners,
// and the route of anyone who's currently getting directions.
function Live() {
    const { data, error } = useBuilding();
    const live = useLiveTracking();
    const [level, setLevel] = useState(1);
    const [focusTag, setFocusTag] = useState("");

    const floor = data?.floors.find((f) => f.level === level) ?? data?.floors[0];
    const graph = useRouteGraph(floor?.level);
    const floorRooms = useMemo(() => (data?.rooms ?? []).filter((r) => r.level === floor?.level), [data, floor]);

    const routes = useMemo(() => {
        if (!graph || !data) return [];
        return (live.navs ?? []).map((n) => {
            const tag = live.tags.find((t) => t.id === n.tag && t.floor === graph.floor && t.x !== null);
            const room = data.rooms.find((r) => r.id === n.room);
            if (!tag || !room) return null;
            const r = route(graph, tag, room);
            return r && { tag: n.tag, room, points: r.points };
        }).filter(Boolean);
    }, [live, graph, data]);

    if (error) return <><NavBar /><p className="nv-message">Could not load the map: {error}</p></>;
    if (!data || !floor) return <><NavBar /><p className="nv-message">Loading...</p></>;

    const online = live.nodes.filter((n) => n.online).length;

    return (
        <>
            <NavBar />
            <main className="maps-page nv-page">
                <header className="nv-header">
                    <div>
                        <h1>Live Tracking</h1>
                        <p className="nv-sub">
                            <span className={`live-dot ${live.status}`} />{" "}
                            {live.status === "live"
                                ? `${online}/${live.nodes.length} scanners online · ${live.tags.length} tag${live.tags.length === 1 ? "" : "s"} in range`
                                : "Connecting to the tracker... (on the demo WiFi?)"}
                        </p>
                    </div>
                    <div className="floor-selector">
                        {data.floors.map((f) => (
                            <button key={f.id} type="button" className={f.level === floor.level ? "active-floor" : ""}
                                    onClick={() => setLevel(f.level)}>{f.name}</button>
                        ))}
                    </div>
                </header>

                <div className="nv-layout">
                    <div className="nv-map-col">
                        <FloorMap floor={floor} rooms={floorRooms}
                                  highlightRoomIds={new Set(routes.map((r) => r.room.id))}>
                            {routes.map((r) => (
                                <Polyline key={r.tag} positions={r.points.map(([x, y]) => toLatLng(floor, x, y))}
                                          pathOptions={{ color: "#2563eb", weight: 5, className: "nv-route" }} interactive={false} />
                            ))}
                            <LiveTrackingLayer live={live} floor={floor} rings={focusTag || undefined} />
                        </FloorMap>
                    </div>
                    <aside className="nv-side">
                        <section className="nv-card">
                            <h2>Tags</h2>
                            {live.tags.length === 0 && <p className="nv-sub">No tags in range.</p>}
                            {live.tags.map((t) => {
                                const room = t.x !== null ? roomAt(data.rooms, t.x, t.y, t.floor) : null;
                                const navTo = (live.navs ?? []).find((n) => n.tag === t.id);
                                return (
                                    <button key={t.id} type="button" className={`live-tag ${focusTag === t.id ? "focused" : ""}`}
                                            onClick={() => { setFocusTag(focusTag === t.id ? "" : t.id); if (t.floor !== null) setLevel(t.floor); }}>
                                        <strong>{t.id}</strong>
                                        <span>{t.x === null ? "near an unplaced scanner" : room ? room.name : "Hallway"}</span>
                                        {navTo && <span className="nv-going">→ heading to {navTo.roomName}</span>}
                                        <small>nearest scanner {t.nearestNode} · ~{t.accuracyM} m · {t.heardBy.length} scanner{t.heardBy.length === 1 ? "" : "s"}</small>
                                    </button>
                                );
                            })}
                            <p className="nv-sub">Tap a tag to see each scanner's distance estimate.</p>
                        </section>
                        <p className="nv-foot"><Link to="/demo">Directions demo</Link> · <Link to="/setup">Setup</Link></p>
                    </aside>
                </div>
            </main>
        </>
    );
}

export default Live;
