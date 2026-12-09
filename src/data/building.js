// Loads Drosdick's floors and rooms: from Supabase when it's reachable, else
// from the snapshot bundled with the site (public/data/building.json, made by
// `npm run snapshot`). Phones on the Pi's offline WiFi always end up on the
// snapshot, so the map and directions keep working with no internet.
import { supabase } from "../lib/supabaseClient";

const SNAPSHOT_URL = "/data/building.json";
const SUPABASE_TIMEOUT_MS = 4000;
const DEFAULT_W = 1600;
const DEFAULT_H = 1000;

let cache = null;

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
    ]);
}

async function fetchSupabase() {
    if (!supabase) throw new Error("Supabase not configured");
    const { data: building, error } = await supabase
        .from("buildings").select("*, floors (*)").eq("id", 1).single();
    if (error) throw error;
    const floorIds = (building.floors ?? []).map((f) => f.id);
    const { data: rooms, error: roomError } = await supabase.from("rooms").select("*").in("floor_id", floorIds);
    if (roomError) throw roomError;
    const { floors, ...rest } = building;
    return { source: "supabase", building: rest, floors, rooms };
}

async function fetchSnapshot() {
    const res = await fetch(SNAPSHOT_URL);
    if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
    return res.json();
}

function polygonCenter(points) {
    // vertex average, ignoring a repeated closing point
    const pts = points.length > 1 && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1]
        ? points.slice(0, -1) : points;
    const x = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const y = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    return [x, y];
}

function normalize(raw) {
    const floors = (raw.floors ?? [])
        .map((f) => ({
            id: f.id,
            level: Number(f.level),
            name: f.name,
            imageUrl: f.image_url,
            width: Number(f.map_width ?? f.image_width ?? DEFAULT_W),
            height: Number(f.map_height ?? f.image_height ?? DEFAULT_H),
        }))
        .sort((a, b) => a.level - b.level);
    const levelByFloorId = new Map(floors.map((f) => [f.id, f.level]));

    const rooms = (raw.rooms ?? [])
        .map((r) => {
            const polygon = (Array.isArray(r.polygon) ? r.polygon : r.coordinates ?? [])
                .map(([x, y]) => [Number(x), Number(y)]);
            if (polygon.length < 3 || polygon.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) {
                console.warn(`room ${r.id} (${r.name}) has a bad polygon, skipped`);
                return null;
            }
            return {
                id: String(r.id),
                sourceId: r.source_id != null ? String(r.source_id) : null,
                floorId: r.floor_id,
                level: levelByFloorId.get(r.floor_id) ?? null,
                name: r.name ?? "Unnamed room",
                roomNumber: r.room_number ?? "",
                category: (r.category ?? "Other").trim(),
                description: r.description ?? "",
                keywords: r.search_keywords ?? [],
                polygon,
                center: polygonCenter(polygon),
            };
        })
        .filter(Boolean)
        .sort((a, b) => a.name.localeCompare(b.name));

    return { source: raw.source ?? "snapshot", building: raw.building ?? { name: "Drosdick Hall" }, floors, rooms };
}

// A private address or *.local (but not localhost, where `npm run dev` runs) means
// the page came from the Pi, whose network has no internet.
function servedFromPi() {
    const h = window.location.hostname;
    return /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.endsWith(".local") || h === "nav.drosdick";
}

export async function loadBuilding() {
    if (cache) return cache;
    let raw;
    try {
        // served by the Pi (its own WiFi, no internet): don't wait on Supabase at all
        if (servedFromPi()) throw new Error("served from the Pi");
        raw = await withTimeout(fetchSupabase(), SUPABASE_TIMEOUT_MS);
        if (!raw.floors?.length) throw new Error("no floors in Supabase");
    } catch (err) {
        if (supabase) console.warn("Supabase unavailable, using bundled snapshot:", err.message ?? err);
        raw = await fetchSnapshot();
    }
    cache = normalize(raw);
    return cache;
}

// "?room=" links can carry a Supabase id, a CSV id or a room number
export function findRoom(rooms, key) {
    if (!key) return null;
    const k = String(key).trim().toLowerCase();
    return rooms.find((r) => r.id === k) ??
        rooms.find((r) => r.sourceId?.toLowerCase() === k) ??
        rooms.find((r) => r.roomNumber.toLowerCase() === k) ?? null;
}

export function searchRooms(rooms, query) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const scored = [];
    for (const r of rooms) {
        const hay = [r.name, r.roomNumber, r.category, ...r.keywords].join(" ").toLowerCase();
        if (!hay.includes(q)) continue;
        const score = r.roomNumber.toLowerCase() === q ? 0
            : r.roomNumber.toLowerCase().startsWith(q) ? 1
            : r.name.toLowerCase().startsWith(q) ? 2 : 3;
        scored.push([score, r]);
    }
    return scored.sort((a, b) => a[0] - b[0]).map(([, r]) => r);
}

// point-in-polygon (ray casting) in map coordinates (y-down)
export function roomAt(rooms, x, y, level) {
    return rooms.find((room) => {
        if (room.level !== level) return false;
        const ring = room.polygon;
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i];
            const [xj, yj] = ring[j];
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    }) ?? null;
}

export const ROOM_COLORS = {
    "Administrative Offices": "#dc2626",
    Classroom: "#ea580c",
    Dining: "#0ea5e9",
    Elevator: "#a21caf",
    "Graduate Space": "#be123c",
    Laboratory: "#16a34a",
    "Meeting Room": "#db2777",
    Restroom: "#ca8a04",
    Stairs: "#92400e",
    "Study Space": "#2563eb",
};

export function roomColor(category) {
    return ROOM_COLORS[category] ?? "#64748b";
}
