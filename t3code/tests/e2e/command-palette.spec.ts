import { expect, test } from "@playwright/test";

test.describe("command palette", () => {
test.beforeEach(async ({ page }) => {
await page.goto("/");
await page.waitForLoadState("domcontentloaded");
await expect(
page.locator("#root, #app, main, [role='main']").first(),
).toBeVisible();
});

test.afterEach(async ({ page }) => {
// Close the palette and clean up any state created by the test.
await page.keyboard.press("Escape").catch(() => undefined);
await page
.evaluate(() => {
window.localStorage.clear();
window.sessionStorage.clear();
})
.catch(() => undefined);
});

test("opens with the keyboard shortcut and searches for a command", async ({
page,
}) => {
await page.keyboard.press("ControlOrMeta+K");

const palette = page
  .locator(
    '[role="dialog"], [data-testid="command-palette"], [cmdk-dialog], [data-slot="command-dialog"]',
  )
  .first();
await expect(palette).toBeVisible();

const search = page
  .locator(
    '[role="dialog"] input, [data-testid="command-palette"] input, input[placeholder*="Search" i], input[placeholder*="Type a command" i]',
  )
  .first();
await expect(search).toBeVisible();

await search.pressSequentially("New");

const results = page
  .locator(
    '[role="option"], [role="menuitem"], [cmdk-item], [data-slot="command-item"]',
  )
  .first();
await expect(results).toBeVisible();

await page.keyboard.press("Escape");
await expect(palette).toBeHidden();

});
});