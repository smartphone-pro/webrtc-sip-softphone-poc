import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  workers: 1, // 同じ内線を複数テストで使うため直列に実行する
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  outputDir: "test-results",
  use: {
    baseURL: "http://localhost:5173",
    viewport: { width: 1360, height: 860 },
    video: { mode: "on", size: { width: 1360, height: 860 } },
    trace: "retain-on-failure",
    launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
  },
  webServer: {
    command: "npx vite --host 127.0.0.1",
    url: "http://localhost:5173",
    reuseExistingServer: true,
  },
});
