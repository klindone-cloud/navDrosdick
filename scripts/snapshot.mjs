// Writes public/data/building.json: the building, floors and rooms the map
// needs, so the site works with no internet (phones on the Pi's own WiFi
// can't reach Supabase).
//
//   npm run snapshot
//
// With VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY in .env / .env.local
// it copies the live Supabase data; otherwise it builds from
// public/data/FirstFloor2.csv. Run it again whenever rooms change.

import fs from "node:fs";
import path from "node:path";
import Papa from "papaparse";
import { createClient } from "@supabase/supabase-js";

const root = path.resolve(import.meta.dirname, "..");
const OUT = path.join(root, "public", "data", "building.json");

function loadEnv() {
    const env = { ...process.env };
    for (const name of [".env", ".env.local"]) {
        const file = path.join(root, name);
        if (!fs.existsSync(file)) continue;
        for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
            const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/);
            if (m && !(m[1] in process.env)) env[m[1]] = m[2];
        }
    }
    return env;
}

const DEFAULT_FLOORS = [
    { id: 0, level: 0, name: "Ground Floor", image_url: "/floors/DrosdickGroundFloor.png", map_width: 1600, map_height: 1000 },
    { id: 1, level: 1, name: "First Floor", image_url: "/floors/DrosdickFirstFloor.png", map_width: 1600, map_height: 1000 },
];

function fromCsv() {
    const csv = fs.readFileSync(path.join(root, "public", "data", "FirstFloor2.csv"), "utf8");
    const rows = Papa.parse(csv, { header: true, skipEmptyLines: true,
                                   transformHeader: (h) => h.trim().toLowerCase() }).data;
    const rooms = rows.map((r) => ({
        id: Number(r.id),
        floor_id: 1,
        source_id: String(r.id),
        name: r.location.trim(),
        room_number: r.locationnumber.trim(),
        category: r.category.trim(),
        description: "",
        polygon: ["p1", "p2", "p3", "p4", "p5"].map((k) => r[k].split(",").map((v) => Number(v.trim()))),
    }));
    return {
        building: { id: 1, name: "Drosdick Hall", description: "Select a room to see where it is, or get directions." },
        floors: DEFAULT_FLOORS,
        rooms,
    };
}

async function fromSupabase(url, key) {
    const db = createClient(url, key);
    const { data: building, error: e1 } = await db.from("buildings").select("*, floors (*)").eq("id", 1).single();
    if (e1) throw e1;
    const floorIds = building.floors.map((f) => f.id);
    const { data: rooms, error: e2 } = await db.from("rooms").select("*").in("floor_id", floorIds);
    if (e2) throw e2;
    const { floors, ...rest } = building;
    return { building: rest, floors, rooms };
}

const env = loadEnv();
let data, source;
if (env.VITE_SUPABASE_URL && env.VITE_SUPABASE_PUBLISHABLE_KEY) {
    data = await fromSupabase(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_PUBLISHABLE_KEY);
    source = "supabase";
} else {
    data = fromCsv();
    source = "FirstFloor2.csv";
}
data = { source, generated: new Date().toISOString(), ...data };
fs.writeFileSync(OUT, JSON.stringify(data, null, 1) + "\n");
console.log(`wrote ${path.relative(root, OUT)} from ${source}: ${data.floors.length} floors, ${data.rooms.length} rooms`);
