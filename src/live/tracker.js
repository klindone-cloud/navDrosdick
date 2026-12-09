// Where the live tracking server is. Default: same origin (the Pi serves the
// site itself; `npm run dev` proxies /api to a local server). Override with
//   VITE_TRACKER_URL at build time (e.g. the Vercel site + a tunnel to the Pi)
//   ?tracker=https://... in the URL once (remembered on that phone)
const STORE_KEY = "navTrackerUrl";
const ADMIN_KEY_STORE = "navAdminKey";
const TAG_STORE = "navMyTag";

export function trackerBase() {
    const fromQuery = new URLSearchParams(window.location.search).get("tracker");
    if (fromQuery !== null) {
        if (fromQuery) localStorage.setItem(STORE_KEY, fromQuery.replace(/\/$/, ""));
        else localStorage.removeItem(STORE_KEY);
    }
    return localStorage.getItem(STORE_KEY) ?? (import.meta.env.VITE_TRACKER_URL ?? "").replace(/\/$/, "");
}

export const apiUrl = (path) => `${trackerBase()}/api/${path}`;

export function getAdminKey() {
    return localStorage.getItem(ADMIN_KEY_STORE) ?? "";
}

export function setAdminKey(key) {
    if (key) localStorage.setItem(ADMIN_KEY_STORE, key);
    else localStorage.removeItem(ADMIN_KEY_STORE);
}

export async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(apiUrl(path), {
        method,
        headers: { "Content-Type": "application/json", "X-Admin-Key": getAdminKey() },
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
}

// which tag "I" am carrying, remembered per phone
export const getMyTag = () => localStorage.getItem(TAG_STORE) ?? "";
export function setMyTag(id) {
    if (id) localStorage.setItem(TAG_STORE, id);
    else localStorage.removeItem(TAG_STORE);
}

// On the Pi's Wi-Fi the phone itself is tracked (scanners in "mode wifi"
// measure its own packets). The server finds this phone's MAC from its IP and
// hands back its tag, PHONE-xxxx. Off the Pi's network this just fails quietly.
export async function identifyPhone() {
    try {
        const r = await api("whoami");
        if (r.ok && r.tag) {
            setMyTag(r.tag);
            return r.tag;
        }
    } catch { /* not on the Pi's network */ }
    return null;
}
