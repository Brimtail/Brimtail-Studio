import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  resolve: {
    alias: {
      "@brimtail/shared-types": path.resolve(__dirname, "../../packages/shared-types/src/index.ts"),
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: { port: 1420, strictPort: true, host: "127.0.0.1" },
  build: { target: "es2022", chunkSizeWarningLimit: 2000 },
});
