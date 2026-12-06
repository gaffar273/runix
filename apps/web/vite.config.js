import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": { target: "http://127.0.0.1:4000", rewrite: path => path.slice(4) },
      "/webhooks/github": "http://127.0.0.1:4000"
    }
  }
});
