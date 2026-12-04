// デモ動画の録画用（通常のテストとは別。npx playwright test --config demo/demo.config.ts）
import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  timeout: 240_000,
  workers: 1,
  reporter: "list",
  outputDir: "../test-results/demo",
  use: { baseURL: "http://localhost:5173", viewport: { width: 1360, height: 860 }, launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } },
  webServer: { command: "npx vite --host 127.0.0.1", url: "http://localhost:5173", reuseExistingServer: true },
});
