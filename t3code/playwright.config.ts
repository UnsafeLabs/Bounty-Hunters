import { defineConfig, devices } from "@playwright/test";

// The web app dev server is Vite (apps/web, pnpm dev).
// Vite's default port is 5173; allow it to be overridden for local use.
const port = Number(process.env.PORT ?? process.env.VITE_PORT ?? 5173);
const baseURL =
process.env.PLAYWRIGHT_BASE_URL ?? http://127.0.0.1:${port};

export default defineConfig({
testDir: "./tests/e2e",
fullyParallel: true,
forbidOnly: !!process.env.CI,
retries: process.env.CI ? 2 : 0,
workers: process.env.CI ? 1 : undefined,
reporter: process.env.CI ? "github" : "list",
use: {
baseURL,
trace: "on-first-retry",
screenshot: "only-on-failure",
video: "retain-on-failure",
// Headless in CI, headed locally so a developer can watch the browser.
headless: !!process.env.CI,
},
projects: [
{
name: "chromium",
use: { ...devices["Desktop Chrome"] },
},
],
webServer: {
command: "pnpm --filter @t3tools/web dev",
url: baseURL,
reuseExistingServer: !process.env.CI,
timeout: 120 * 1000,
},
});