import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // 発信ジョブ API（dialer）へのプロキシ
    proxy: { "/api": "http://localhost:8000" },
  },
});
