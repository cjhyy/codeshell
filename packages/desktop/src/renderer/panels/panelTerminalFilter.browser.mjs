/* global document, window */
import assert from "node:assert/strict";

export async function checkConsoleIdentity(panel) {
  const current = panel.getByRole("tabpanel");
  const identity = current.locator("[data-console-identity]");
  assert.equal(await identity.count(), 1);
  const app = identity.getByText("fixture-data", { exact: true });
  const directory = identity.getByText('"/project A\\u202e/demo"', { exact: true });
  assert.ok(await app.isVisible());
  assert.ok(await directory.isVisible());
  assert.equal(
    await identity.evaluate((node) => {
      const header = node.parentElement;
      return header.scrollWidth <= header.clientWidth && node.scrollWidth <= node.clientWidth;
    }),
    true,
    "the ID and project fit beside Reopen and Copy",
  );
}

// A GUI with "client" in the title must never be a fallback for a CLI lookup.
export async function checkLauncherCLI(page, launcher, existing = false) {
  const input = launcher.getByRole("searchbox");
  const picker = launcher.locator("[data-panel-launcher-consoles]");
  const focused = (locator) => locator.evaluate((el) => el === document.activeElement);
  const snapshot = () =>
    page.evaluate(() => [
      window.fixtureState,
      window.terminalRequests.length,
      window.ptyWrites.length,
      window.mounts.length,
    ]);
  const before = await snapshot();
  await input.fill(existing ? "CLI fixture-data #99" : "CLI");
  assert.equal(await launcher.locator("[data-panel-launcher-kind]").count(), 0);
  assert.equal(await launcher.locator("[data-launcher-terminal]").count(), 0);
  assert.match(await launcher.innerText(), /No matching CLI tabs in this conversation/);
  await input.press("Enter");
  assert.ok(await focused(input));
  assert.deepEqual(await snapshot(), before);
  await input.press("ArrowUp");
  assert.ok(await focused(picker));
  await page.keyboard.press("Escape");
  assert.ok(await focused(input));
  await input.press("ArrowDown");
  assert.ok(await focused(picker));
  assert.deepEqual(await snapshot(), before);
  if (existing) return;
  await input.fill("CLI  Data  fixture-data  1.2.3  ");
  await input.press("Enter");
  assert.deepEqual(await snapshot(), before);
  await input.press("ArrowDown");
  assert.ok(await focused(picker));
  await picker.press("Enter");
  const filter = page.getByRole("searchbox", { name: "Filter panel CLI" });
  await filter.waitFor({ timeout: 5000 });
  assert.equal(await filter.inputValue(), "Data fixture-data 1.2.3");
  assert.equal(await page.getByRole("menuitem").count(), 1);
  assert.ok(await focused(filter));
  assert.ok(
    !(await page.evaluate(() => JSON.stringify(window.fixtureState))).includes("Data fixture-data"),
  );
  await filter.press("Escape");
  assert.equal(await filter.inputValue(), "", "clear this menu only");
}

// Two live copies of the same panel. Tab 4 is active and only #3 is a
// return target. Looking up a package must never launch or type into a PTY.
export async function checkPanelTerminalFilter(page, trigger) {
  const snapshot = () =>
    page.evaluate(() => [window.terminalRequests.length, window.ptyWrites.length]);
  const before = await snapshot();
  await trigger.click();
  const menu = page.getByRole("menu");
  const filter = page.getByRole("searchbox", { name: /Filter panel CLI/ });
  const items = menu.getByRole("menuitem");
  await filter.waitFor({ timeout: 4000 });
  assert.equal(await items.count(), 2);
  await items.first().focus();
  await page.keyboard.press("/");
  assert.ok(await filter.evaluate((el) => el === document.activeElement));
  assert.equal(await filter.inputValue(), "");
  await page.keyboard.type("DATA fixture #3  ");
  assert.equal(await items.count(), 1);
  assert.match(await items.first().innerText(), /Tab 3/u);
  await filter.dispatchEvent("compositionstart", { data: "" });
  await filter.fill("missing");
  await filter.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(await items.count(), 1);
  await filter.dispatchEvent("compositionend", { data: "missing" });
  await menu.getByRole("status").waitFor({ timeout: 3000 });
  assert.equal(await items.count(), 0);
  await filter.press("Enter");
  assert.ok(await filter.evaluate((el) => el === document.activeElement));
  await filter.press("Escape");
  assert.equal(await filter.inputValue(), "");
  assert.equal(await items.count(), 2);
  await filter.fill("fixture");
  await filter.press("ArrowUp");
  assert.ok(await items.last().evaluate((el) => el === document.activeElement));
  await page.keyboard.press("/");
  assert.equal(await filter.inputValue(), "fixture");
  await filter.press("ArrowDown");
  assert.ok(await items.first().evaluate((el) => el === document.activeElement));
  await filter.fill("fixture #0");
  assert.equal(await items.count(), 0);
  await filter.fill("fixture #4");
  assert.equal(await items.count(), 0);
  await filter.fill("fixture 1.2.3");
  assert.equal(await items.count(), 1);
  await filter.press("Enter");
  assert.ok(await items.first().evaluate((el) => el === document.activeElement));
  await items.first().dispatchEvent("keydown", { key: "Enter", repeat: true });
  assert.equal(await menu.isVisible(), true);
  assert.deepEqual(await snapshot(), before);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await trigger.click();
  assert.equal(await filter.inputValue(), "");
  assert.equal(await items.count(), 2);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await snapshot(), before);
}
