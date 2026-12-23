import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
    plugins: [solid(), tailwindcss()],
    server: {
        port: 5173,
        proxy: {
            "/api": "http://127.0.0.1:3100",
            "/ws": {
                target: "ws://127.0.0.1:3100",
                ws: true,
            },
        },
    },
});
