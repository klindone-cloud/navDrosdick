// Calibration shared by /setup and /demo: hold the tag still at a known distance
// from a scanner, take the median signal over a few seconds, and fit the
// distance model (signal at 1 m, and how fast it fades with distance).
import { api } from "./tracker";

export const SAMPLE_SECONDS = 6;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// median RSSI of `tagId` at `nodeId` over the next SAMPLE_SECONDS
export async function measure(tagId, nodeId, label = nodeId) {
    await wait(SAMPLE_SECONDS * 1000);
    const res = await api(`samples?tag=${encodeURIComponent(tagId)}&node=${encodeURIComponent(nodeId)}&seconds=${SAMPLE_SECONDS}`);
    if (res.count < 3) throw new Error(`only ${res.count} readings; is the tag on and near ${label}?`);
    return res.median;
}

// signal at 1 m, for every scanner (clears per-scanner overrides) or just one
export async function saveOneMeter(rssi, nodeId, nodes, applyAll = true) {
    const r = Math.round(rssi);
    if (r > -20 || r < -95) throw new Error(`${r} dBm at 1 m doesn't look right; try again`);
    if (applyAll) {
        await api("model", { method: "POST", body: { txPower: r } });
        await Promise.all(nodes.filter((n) => Number.isFinite(n.txPower))
            .map((n) => api(`nodes/${encodeURIComponent(n.id)}`, { method: "POST", body: { txPower: null } })));
    } else {
        await api(`nodes/${encodeURIComponent(nodeId)}`, { method: "POST", body: { txPower: r } });
    }
    return r;
}

// fade rate from the signal at a measured distance over 1 m
export async function saveDistance(rssi, meters, txAt1m) {
    const n = (txAt1m - rssi) / (10 * Math.log10(meters));
    if (!(n >= 1 && n <= 6)) throw new Error(`got a fade of ${n.toFixed(2)}, which is off; redo the 1 m step first`);
    const rounded = Math.round(n * 100) / 100;
    await api("model", { method: "POST", body: { pathLossExponent: rounded } });
    return rounded;
}
