import { useEffect, useState } from "react";

// Subscribes to the Raspberry Pi tracking server's live stream.
// The site talks to /api/stream on its own origin: the Pi serves the site
// itself, and in `npm run dev` Vite proxies /api to the local server
// (see vite.config.js). On Vercel there's no tracker, so this stays "offline".
const STREAM_URL = "/api/stream";
const RETRY_MS = 10000;

export default function useLiveTracking() {
    const [live, setLive] = useState({ status: "connecting", tags: [], nodes: [] });

    useEffect(() => {
        let source = null;
        let retryTimer = null;
        let stopped = false;

        function connect() {
            source = new EventSource(STREAM_URL);
            source.onmessage = (e) => {
                try {
                    const data = JSON.parse(e.data);
                    setLive({ status: "live", tags: data.tags ?? [], nodes: data.nodes ?? [] });
                } catch {
                    /* ignore malformed frame */
                }
            };
            source.onerror = () => {
                // EventSource retries network drops on its own; if it gave up
                // (e.g. no tracker at this address) try again later ourselves.
                setLive((prev) => ({ ...prev, status: "offline", tags: [] }));
                if (source.readyState === EventSource.CLOSED && !stopped) {
                    retryTimer = setTimeout(connect, RETRY_MS);
                }
            };
        }

        connect();
        return () => {
            stopped = true;
            clearTimeout(retryTimer);
            source?.close();
        };
    }, []);

    return live;
}

// ray-casting point-in-polygon on GeoJSON [x, y] rings
export function roomAt(rooms, x, y, floor) {
    return rooms.find((room) => {
        if (Number(room.properties.level) !== floor) return false;
        const ring = room.geometry.coordinates[0];
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i];
            const [xj, yj] = ring[j];
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    });
}
