import { useEffect, useState } from "react";
import { apiUrl, identifyPhone } from "./tracker";

// Subscribes to the tracking server's live stream (Server-Sent Events).
// status: "connecting" | "live" | "offline". On Vercel with no tracker
// configured this just stays "offline" and the map works without it.
const RETRY_MS = 5000;
const STALE_MS = 6000; // no frame for this long = treat as offline

const EMPTY = { status: "connecting", tags: [], nodes: [], navs: [], model: null, lights: null, tracking: null };
// While a page is open on the Pi's Wi-Fi, ping it a few times a second so the
// phone keeps sending packets the scanners can measure (an idle iPhone only
// talks to the access point now and then).
const PING_MS = 250;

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
                    setLive({ status: "live", tags: data.tags ?? [], nodes: data.nodes ?? [], navs: data.navs ?? [],
                              model: data.model ?? null, lights: data.lights ?? null, tracking: data.tracking ?? null });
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
        // on the Pi's Wi-Fi, register this phone (MAC -> PHONE-xxxx) from every page
        identifyPhone();
        const idTimer = setInterval(identifyPhone, 20000);
        let pinging = false;
        const pingTimer = setInterval(() => {
            if (pinging || document.hidden || source?.readyState !== EventSource.OPEN) return;
            pinging = true;
            fetch(apiUrl("ping"), { cache: "no-store" }).catch(() => {}).finally(() => { pinging = false; });
        }, PING_MS);
        return () => {
            stopped = true;
            clearInterval(pingTimer);
            clearInterval(idTimer);
            clearTimeout(retryTimer);
            clearTimeout(staleTimer);
            source?.close();
        };
    }, []);

    return live;
}
