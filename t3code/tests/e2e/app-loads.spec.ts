import { expect, test } from "@playwright/test";

test.describe("app loads", () => {
test.afterEach(async ({ page }) => {
// Clean up any state created by the test.
await page
.evaluate(() => {
window.localStorage.clear();
window.sessionStorage.clear();
})
.catch(() => undefined);
});

test("renders the main layout without errors", async ({ page }) => {
const pageErrors: Error[] = [];
page.on("pageerror", (error) => pageErrors.push(error));

await page.goto("/");
await page.waitForLoadState("domcontentloaded");

await expect(page.locator("body")).toBeVisible();

const app = page.locator("#root, #app, main, [role='main']").first();
await expect(app).toBeVisible();

// No Vite error overlay and no uncaught exception while loading.
await expect(page.locator("vite-error-overlay")).toHaveCount(0);
await expect(page.locator("body")).not.toBeEmpty();
expect(pageErrors).toEqual([]);

});
});