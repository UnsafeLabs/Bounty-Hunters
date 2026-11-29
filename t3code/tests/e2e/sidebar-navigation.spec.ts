import { expect, test } from "@playwright/test";

test.describe("sidebar navigation", () => {
test.beforeEach(async ({ page }) => {
await page.goto("/");
await page.waitForLoadState("domcontentloaded");
await expect(
page.locator("#root, #app, main, [role='main']").first(),
).toBeVisible();
});

test.afterEach(async ({ page }) => {
// Clean up any state created by the test (e.g. a new chat/session).
await page
.evaluate(() => {
window.localStorage.clear();
window.sessionStorage.clear();
})
.catch(() => undefined);
});

test("clicks at least three sidebar items and the main content changes", async ({
page,
}) => {
const sidebar = page
.locator(
'aside, [data-testid="sidebar"], [data-testid="app-sidebar"], nav[aria-label]',
)
.first();
await expect(sidebar).toBeVisible();

const main = page.locator("main, [role='main']").first();
const mainText = async () =>
  (await main.innerText().catch(() => "")).trim();

// Prefer real navigation links; fall back to buttons if the sidebar
// uses them (e.g. New Chat / view switchers).
let items = sidebar.locator("a[href]");
if ((await items.count()) < 3) {
  items = sidebar.locator("a, button");
}
expect(await items.count()).toBeGreaterThanOrEqual(3);

// Pick the first three distinct labelled items.
const candidates: { index: number; label: string }[] = [];
const count = await items.count();
for (let i = 0; i < count && candidates.length < 3; i++) {
  const item = items.nth(i);
  const label = (
    (await item.innerText().catch(() => "")) ||
    (await item.getAttribute("aria-label")) ||
    ""
  ).trim();
  if (label && !candidates.some((c) => c.label === label)) {
    candidates.push({ index: i, label });
  }
}
expect(candidates.length).toBeGreaterThanOrEqual(3);

const visited = new Set<string>();
let contentChanged = 0;

for (const { index, label } of candidates) {
  const beforeUrl = page.url();
  const beforeText = await mainText();

  await items.nth(index).click();
  await page
    .waitForLoadState("domcontentloaded")
    .catch(() => undefined);
  await expect(main).toBeVisible();

  const afterUrl = page.url();
  const afterText = await mainText();
  if (afterUrl !== beforeUrl || afterText !== beforeText) {
    contentChanged++;
  }
  visited.add(label);
}

expect(visited.size).toBeGreaterThanOrEqual(3);
expect(contentChanged).toBeGreaterThanOrEqual(1);

});
});