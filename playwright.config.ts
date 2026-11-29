import { defineConfig, devices } from "@playwright/test";

const port = 3100;

export default defineConfig({
  testDir: "e2e",
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: { baseURL: `http://localhost:${port}`, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx tsx e2e/seed.ts && npx next start --port ${port}`,
    url: `http://localhost:${port}/api/feed`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: { SQLITE_PATH: ".data/e2e.sqlite", DATABASE_URL: "", POSTGRES_URL: "", ENABLE_WORKER: "false" },
  },
});
