import { useEffect, useState } from "react";
import { apiUrl } from "./tracker";

// Subscribes to the tracking server's live stream (Server-Sent Events).
// status: "connecting" | "live" | "offline". On Vercel with no tracker
// configured this just stays "offline" and the map works without it.
const RETRY_MS = 5000;
const STALE_MS = 6000; // no frame for this long = treat as offline

const EMPTY = { status: "connecting", tags: [], nodes: [], navs: [], model: null };

export default function useLiveTracking() {
    const [live, setLive] = useState(EMPTY);

    useEffect(() => {
        let source = null;
        let retryTimer = null;
        let staleTimer = null;
        let stopped = false;

        const markOffline = () => setLive((prev) => ({ ...prev, status: "offline", tags: [] }));

        function connect() {
            source = new EventSource(apiUrl("stream"));
            source.onmessage = (e) => {
                try {
                    const data = JSON.parse(e.data);
                    setLive({ status: "live", tags: data.tags ?? [], nodes: data.nodes ?? [], navs: data.navs ?? [], model: data.model ?? null });
                    clearTimeout(staleTimer);
                    staleTimer = setTimeout(markOffline, STALE_MS);
                } catch {
                    /* ignore malformed frame */
                }
            };
            source.onerror = () => {
                markOffline();
                // EventSource retries network drops by itself; if it gave up, retry ourselves
                if (source.readyState === EventSource.CLOSED && !stopped) {
                    retryTimer = setTimeout(connect, RETRY_MS);
                }
            };
        }

        connect();
        return () => {
            stopped = true;
            clearTimeout(retryTimer);
            clearTimeout(staleTimer);
            source?.close();
        };
    }, []);

    return live;
}
