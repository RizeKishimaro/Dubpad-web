

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  plugins: [react()],

  optimizeDeps: {
    exclude: [
      "onnxruntime-web",
      "@audio/neural-separate",
      "@audio/neural-runtime",
    ],
  },

  worker: {
    format: "es",
  },

  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    headers: isolationHeaders,
    // The page calls /api/v1 on its own origin. Forward that to the backend
    // already running on 8787 so a preview port can load a song.
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        ws: true,
      },
    },
  },

  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    headers: isolationHeaders,
  },
});


