import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

// TRACKER_URL: where the live tracking server runs during `npm run dev`
// (default: one started locally with `node tracking/server/server.mjs`).
const TRACKER_URL = process.env.TRACKER_URL ?? "http://localhost:8080";

export default defineConfig({
    plugins: [basicSsl()],
    server: {
        host: true,
        proxy: { "/api": { target: TRACKER_URL, changeOrigin: true } },
    },
});
