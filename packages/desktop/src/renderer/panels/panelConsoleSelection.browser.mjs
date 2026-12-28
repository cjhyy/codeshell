/* global document, window */
import assert from "node:assert/strict";

export async function checkStartupReview(page, plus, launcher, settle) {
  await page.goto("https://panel-launcher.test/");
  await page.setViewportSize({ width: 360, height: 460 });
  await page.evaluate(() => {
    window.renderFixture({
      lang: "zh",
      mode: "light",
      pane: 320,
      projectPath: "/review",
      review: true,
    });
    window.checks = [];
    window.codeshell.panelDesktopConsolePreference = async (cwd, appId, change) => {
      window.checks.push([appId, Boolean(change)]);
      if (appId === "fixture-final") throw new Error("unavailable");
      return { revision: "old", selection: { appId, version: "1.2.3", current: false } };
    };
  });
  await plus.click();
  await launcher.locator("[data-panel-startup-settings]").click();
  const overview = launcher.locator("[data-panel-startup-overview]");
  const jump = overview.locator("[data-startup-review]");
  await overview.getByRole("alert").waitFor({ timeout: 5000 });
  await settle();
  assert.equal(await jump.count(), 1, "Show a route to unresolved startup settings");
  assert.match(await jump.innerText(), /核对.*2/);
  const records = () =>
    page.evaluate(() => [
      window.checks,
      window.terminalRequests,
      window.serviceTargets,
      window.desktopWrites,
    ]);
  const before = await records();
  const rows = launcher.getByRole("article");
  for (const row of [rows.first(), rows.last(), rows.first()]) {
    await jump.press("Enter");
    await settle();
    const title = row.locator("[data-startup-title]");
    assert.ok(await title.evaluate((el) => el === document.activeElement));
    assert.equal(await title.getAttribute("aria-expanded"), "false");
    assert.ok(
      await row.evaluate((el) => {
        const header = el
          .closest("[data-panel-startup-overview]")
          .querySelector("[data-startup-review]");
        const rect = el.getBoundingClientRect();
        return (
          rect.top >= header.getBoundingClientRect().bottom - 1 &&
          rect.bottom <= window.innerHeight + 1
        );
      }),
      "keep the panel and the reason in view",
    );
  }
  assert.deepEqual(await records(), before, "navigation never retries, starts or saves");
  const search = launcher.getByRole("searchbox");
  await search.fill("fixture-final");
  assert.equal(await jump.count(), 0);
  assert.equal(await rows.count(), 1);
  assert.ok(await rows.getByRole("alert").isVisible());
  await search.fill("fixture-");
  await settle();
  assert.match(await jump.innerText(), /核对.*2/);
  assert.ok(await launcher.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.goto("http://panel-launcher.test/");
}

export async function checkPreferenceMirrors(page, settle) {
  await page.evaluate(() => {
    window.renderFixture({ lang: "en", mode: "light", pane: 500 });
    window.renderPreferences();
  });
  const dock = page.locator("#dock");
  const extensions = page.locator("#extensions");
  const other = page.locator("#other");
  const save = (root) => root.getByRole("button", { name: "Save", exact: true });
  await dock.getByRole("combobox").click();
  await page.getByRole("option", { name: /fixture-data/ }).click();
  const selected = (root) => root.locator("[data-console-choice]");
  assert.equal(await selected(dock).count(), 1, "A collapsed selector needs the exact package ID");
  assert.match(await selected(dock).innerText(), /Not saved.*fixture-data · 1\.2\.3/);
  assert.equal(await selected(extensions).count(), 0);
  await extensions.getByRole("switch").click();
  await settle();
  assert.equal(await dock.getByRole("switch").isChecked(), true, "CLI change reaches the dock");
  assert.equal(await other.getByRole("switch").isChecked(), false);
  assert.equal(await save(dock).isEnabled(), true, "Independent draft survives CLI change");
  await extensions.getByRole("combobox").click();
  await page.getByRole("option", { name: /Ask at every launch/ }).click();
  await save(extensions).click();
  await settle();
  assert.equal(await dock.getByRole("alert").count(), 1, "Show a conflict before saving");
  assert.equal(await save(dock).isEnabled(), false);
  assert.equal(await selected(dock).count(), 0, "A conflict must discard the stale package ID");
  assert.match(await dock.getByRole("combobox").innerText(), /Ask at every launch/);
  assert.match(await other.getByRole("combobox").innerText(), /Chat/);
  await dock.getByRole("switch").click();
  await settle();
  assert.equal(await extensions.getByRole("switch").isChecked(), false);
  assert.deepEqual(
    await page.evaluate(() => [
      window.desktopWrites.length,
      window.prefWrites.length,
      window.ptyStarts.length,
    ]),
    [2, 1, 0],
  );

  // Two panels have the same human-readable title and version. After
  // closing the dropdown, the trigger alone cannot identify the package.
  await page.setViewportSize({ width: 320, height: 620 });
  const trigger = dock.getByRole("combobox");
  await trigger.click();
  await page.getByRole("option", { name: /other-copy/ }).click();
  const label = await trigger.innerText();
  const identity = selected(dock);
  assert.match(await identity.innerText(), /Not saved.*other-copy · 1\.2\.3/);
  for (const control of [trigger, save(dock)])
    assert.equal(await control.getAttribute("aria-describedby"), await identity.getAttribute("id"));
  await save(dock).click();
  await settle();
  assert.equal(await selected(extensions).innerText(), "other-copy · 1.2.3");
  assert.equal(await identity.innerText(), "other-copy · 1.2.3");
  await trigger.click();
  await page.getByRole("option", { name: /fixture-data/ }).click();
  assert.equal(await trigger.innerText(), label);
  assert.match(await identity.innerText(), /Not saved.*fixture-data · 1\.2\.3/);
  assert.ok(await identity.evaluate((node) => node.scrollWidth <= node.clientWidth));
  assert.deepEqual(await page.evaluate(() => window.prefWrites.at(-1).change.selection), {
    appId: "other-copy",
    packageDigest: "b".repeat(64),
  });
  assert.equal(await page.evaluate(() => window.ptyStarts.length), 0);
}
