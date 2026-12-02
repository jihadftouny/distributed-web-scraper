import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Vite builds the UI into dist/ (what the ui container's nginx serves).
 *
 * `npm run dev` (port 5173) forwards /api/* to the API on localhost:3000 with
 * the /api prefix stripped, exactly as nginx does in the container
 * (nginx.conf): the page and the API share one address, so the login cookie
 * is sent and no CORS is needed, in development as in the container.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.API_URL ?? "http://localhost:3000",
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  test: {
    // The tests cover the pure parts (formatting, polling, the API client), so plain Node is enough.
    environment: "node",
  },
});
