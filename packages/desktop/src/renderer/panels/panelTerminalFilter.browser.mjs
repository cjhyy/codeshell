/* global document, window */
import assert from "node:assert/strict";

// The startup card may take the operator to the picker. It cannot grant a
// panel a process, discard an unrelated setting, or copy a shell command.
export async function checkStartupConsoleMenu(page, plus, launcher, settle) {
  for (const empty of [true, false]) await checkStartupVisit(page, plus, launcher, settle, empty);
}

async function checkStartupVisit(page, plus, launcher, settle, empty) {
  await page.goto("https://panel-launcher.test/");
  await page.setViewportSize({ width: 360, height: 540 });
  await page.evaluate(
    (empty) =>
      window.renderFixture({
        pane: 320,
        empty,
        onlyNote: true,
        lang: "en",
        mode: "light",
        projectPath: "/demo",
        consoleIds: ["fixture-other", "fixture-data-twin"],
      }),
    empty,
  );
  if (!empty) await plus.click();
  await launcher.locator("[data-panel-startup-settings]").click();
  await launcher.getByRole("combobox").click();
  await page.getByRole("option", { name: /fixture-other/ }).click();
  const search = launcher.getByRole("searchbox");
  const shortcut = launcher.locator("[data-startup-console-menu]");
  await search.fill("fixture-link");
  assert.equal(await shortcut.count(), 0);
  await search.fill("Data workspace");
  assert.equal(await shortcut.count(), 1, "Open this panel's CLI menu from its startup details");
  const attempts = () =>
    page.evaluate(() =>
      window.terminalRequests.flatMap((request) =>
        request.panelConsole?.packageDigest ? [request.panelConsole.appId] : [],
      ),
    );
  const filter = page.getByRole("searchbox", { name: /Filter panel CLI/ });
  const items = page.getByRole("menuitem");
  for (const action of ["cancel", "open", "revisit"]) {
    assert.equal(await search.inputValue(), "Data workspace");
    assert.match(
      await launcher.locator("[data-console-choice]").innerText(),
      /Not saved.*fixture-other/,
    );
    await shortcut.press("Enter");
    await filter.waitFor();
    await settle();
    assert.equal(await filter.inputValue(), "fixture-data");
    assert.ok(await filter.evaluate((node) => node === document.activeElement));
    assert.equal(await items.count(), action === "revisit" ? 2 : 1);
    assert.deepEqual(await attempts(), action === "revisit" ? ["fixture-data"] : []);
    if (action === "cancel") {
      await filter.press("Escape");
      assert.equal(await filter.inputValue(), "");
      assert.equal(await items.count(), 3);
      await filter.press("Escape");
    } else {
      await filter.press("Enter");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() =>
        window.terminalRequests.some((request) => request.panelConsole?.packageDigest),
      );
    }
    await filter.waitFor({ state: "hidden" });
    await plus.click();
    await launcher.getByRole("searchbox").waitFor();
    assert.equal(await launcher.locator("[data-console-choice]").count(), 1, "settings still open");
  }
  assert.deepEqual(await attempts(), ["fixture-data"]);
  assert.deepEqual(
    await page.evaluate(() => [
      window.prefWrites.length,
      window.desktopWrites.length,
      window.consoleTargets.length,
    ]),
    [0, 0, 0],
  );
}

// Starter copies may share a title, version and the first 63 ID characters.
// Both the deciding character and the installed version must fit before Enter.
export async function checkLongConsoleIDs(page, plus, launcher, settle) {
  await page.goto("https://panel-launcher.test/");
  const ids = ["a", "b"].map((suffix) => "w".repeat(63) + suffix);
  await page.setViewportSize({ width: 320, height: 540 });
  await page.evaluate((consoleIds) => {
    window.renderFixture({
      lang: "en",
      mode: "dark",
      pane: 320,
      onlyNote: true,
      noApps: true,
      projectPath: "/twins",
      consoleIds,
    });
  }, ids);
  await plus.click();
  await launcher.locator("[data-panel-launcher-consoles]").click();
  const menu = page.getByRole("menu");
  const filter = page.getByRole("searchbox", { name: "Filter panel CLI" });
  await filter.waitFor({ timeout: 5000 });
  await settle();
  assert.equal(await menu.getByRole("menuitem").count(), 2);
  const shown = (id) => menu.getByText(id + " · 1.2.3", { exact: true });
  async function expectVisibleIdentity(item) {
    const fits = await item.evaluate((node) => {
      const row = node.closest('[role="menuitem"],[data-launcher-terminal]');
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = row.getBoundingClientRect();
      return Array.from(range.getClientRects()).every(
        (r) =>
          r.left >= rect.left - 1 &&
          r.right <= rect.right + 1 &&
          r.top >= rect.top - 1 &&
          r.bottom <= rect.bottom + 1,
      );
    });
    assert.ok(fits, "show the entire app ID and version before starting a console");
  }
  for (const id of ids) await expectVisibleIdentity(shown(id));
  await filter.fill(ids[1]);
  assert.equal(await menu.getByRole("menuitem").count(), 1);
  await filter.press("Enter");
  assert.ok(await shown(ids[1]).evaluate((node) => document.activeElement.contains(node)));
  const starts = () =>
    page.evaluate(() =>
      window.terminalRequests.flatMap(({ panelConsole }) =>
        panelConsole?.packageDigest ? [panelConsole.appId] : [],
      ),
    );
  assert.deepEqual(await starts(), []);
  await page.keyboard.press("Enter");
  await menu.waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    window.terminalRequests.some((r) => r.panelConsole?.packageDigest),
  );
  assert.deepEqual(await starts(), [ids[1]]);
  await plus.click();
  const shortcut = launcher.locator("[data-launcher-terminal]");
  await shortcut.waitFor({ timeout: 5000 });
  await expectVisibleIdentity(shortcut.getByText(ids[1], { exact: true }));
  assert.deepEqual(await starts(), [ids[1]]);
  await page.goto("http://panel-launcher.test/");
}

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
