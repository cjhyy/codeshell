/* global document, window */
import assert from "node:assert/strict";

export async function checkPanelsWithoutCLI(page, plus, launcher, settle) {
  await checkOpenViewsNow(page, plus, launcher, settle);
  for (const withoutCLI of [true, false]) {
    await page.goto("https://panel-launcher.test/");
    await page.setViewportSize({ width: 360, height: 560 });
    await page.evaluate((withoutCLI) => {
      window.checks = [];
      window.codeshell.panelDesktopConsolePreference = async (_cwd, appId) => {
        window.checks.push(appId);
        return { revision: "off", selection: null };
      };
      window.codeshell.panelConsolePreference = async () => {
        window.checks.push("startup");
        return { revision: "off", selection: null };
      };
      window.renderFixture({
        pane: 320,
        lang: "zh",
        mode: "light",
        projectPath: "/gui",
        withoutCLI,
      });
    }, withoutCLI);
    await plus.click();
    assert.equal(
      await launcher.locator("[data-panel-launcher-consoles]").count(),
      withoutCLI ? 0 : 1,
    );
    await launcher.locator("[data-panel-startup-settings]").click();
    await settle();
    const overview = launcher.locator("[data-panel-startup-overview]");
    const rows = launcher.getByRole("article");
    const cli = overview.locator("[data-startup-column=cli]");
    const search = launcher.getByRole("searchbox");
    assert.equal(await cli.count(), withoutCLI ? 0 : 1);
    assert.equal(await launcher.locator("[data-console-jump]").count(), withoutCLI ? 0 : 1);
    assert.equal(await launcher.getByRole("combobox").count(), withoutCLI ? 0 : 1);
    assert.equal(await rows.first().getByRole("switch").count(), withoutCLI ? 1 : 2);
    const gui = rows.nth(1);
    assert.equal(await gui.getByRole("switch").count(), 1);
    assert.doesNotMatch(await gui.textContent(), /CLI|–/);
    // Opt into a view without touching any terminal setting. A user can
    // change the preferred tab even if this project offers no consoles.
    const open = gui.getByRole("switch");
    await open.click();
    assert.equal(await open.isChecked(), true);
    const first = gui.getByRole("button", { name: /启动时优先显示/ });
    await first.click();
    assert.equal(await first.getAttribute("aria-pressed"), "true");
    assert.equal(await overview.locator("[data-startup-total]").first().textContent(), "1");
    await gui.locator("[data-startup-title]").click();
    assert.equal(await gui.getByRole("switch").count(), 1);
    assert.equal(await first.getAttribute("aria-pressed"), "true");
    await open.click();
    assert.equal(await first.count(), 0);
    assert.equal(await overview.locator("[data-startup-total]").first().textContent(), "0");
    assert.doesNotMatch(await gui.textContent(), /CLI/);
    await search.fill("项目面板");
    await settle();
    assert.ok((await rows.count()) > 1);
    assert.equal(await cli.count(), 0);
    assert.equal(await launcher.getByRole("combobox").count(), 0);
    assert.doesNotMatch(await launcher.innerText(), /终端启动页|运行 CLI/);
    assert.doesNotMatch(await overview.textContent(), /CLI|–/);
    assert.equal(await overview.locator("[data-startup-total]").count(), 1);
    assert.equal(await rows.getByRole("switch").count(), await rows.count());
    assert.equal(await launcher.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    assert.deepEqual(
      await page.evaluate(() => window.checks.sort()),
      withoutCLI ? [] : ["fixture-data", "startup"],
    );
  }
  await page.goto("http://panel-launcher.test/");
}

async function checkOpenViewsNow(page, plus, launcher, settle) {
  for (const withoutCLI of [true, false]) {
    await page.goto("https://panel-launcher.test/");
    await page.setViewportSize({ width: 360, height: 540 });
    await page.evaluate((withoutCLI) => {
      window.renderFixture({
        pane: 320,
        lang: "en",
        mode: "dark",
        withoutCLI,
        projectPath: withoutCLI ? "/only-views" : "/mixed-views",
      });
    }, withoutCLI);
    await page.locator('[role="tab"][id$="-tab-data-retained"]').click();
    const draft = page.locator('textarea[aria-label="data-retained"]');
    await draft.fill("Work in progress");
    await plus.click();
    await launcher.locator("[data-panel-startup-settings]").click();
    const open = launcher.locator("[data-open-startup-views]");
    assert.equal(await open.count(), 0, "No bulk action before selecting any views");
    await settle();
    const firstView = launcher.getByRole("switch", { name: /Open .* on startup/ }).first();
    assert.ok(
      await firstView.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight),
      "The first desktop view switch should fit before scrolling in a 320 × 540 dock",
    );
    if (!withoutCLI) {
      const jump = launcher.locator("[data-console-jump]");
      const trigger = launcher.getByRole("combobox");
      const toolbar = await launcher
        .locator("[data-panel-startup-settings],[data-console-jump],[data-panel-launcher-refresh]")
        .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
      assert.equal(toolbar.length, 3);
      assert.equal(new Set(toolbar).size, 1, "Keep Back, Terminal startup and Refresh on one row");
      await jump.press("Enter");
      await settle();
      assert.ok(await trigger.evaluate((el) => el === document.activeElement));
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert.equal(await page.getByRole("option").count(), 0);
      assert.deepEqual(await page.evaluate(() => window.prefWrites), []);
      await trigger.press("Enter");
      await page.getByRole("option", { name: /fixture-data/ }).click();
      const search = launcher.getByRole("searchbox");
      await search.fill("fixture-link");
      await settle();
      assert.equal(await launcher.getByRole("article").count(), 1);
      assert.equal(await launcher.getByRole("switch").count(), 1);
      assert.equal(await launcher.getByRole("combobox").count(), 0);
      assert.doesNotMatch(await launcher.innerText(), /Terminal startup|Run CLI/);
      await search.press("Escape");
      await launcher.getByRole("combobox").waitFor();
      assert.match(
        await launcher.locator("[data-console-choice]").innerText(),
        /Not saved.*fixture-data/,
      );
      assert.deepEqual(await page.evaluate(() => window.prefWrites), []);
    }
    const rows = launcher.getByRole("article");
    const data = rows.filter({ hasText: "fixture-data" });
    const link = rows.filter({ hasText: "fixture-link" });
    await data.getByRole("switch", { name: /Open .* on startup/ }).click();
    await link.getByRole("switch").click();
    await link.getByRole("button", { name: /first on startup/ }).click();
    await settle();
    assert.equal(await open.count(), 1, "Selected views should be available immediately");
    assert.match(await open.innerText(), /2/);
    assert.ok(await launcher.evaluate((node) => node.scrollWidth <= node.clientWidth));
    await open.press("Enter");
    await settle();
    const first = await page.evaluate(() => window.fixtureState);
    const tab = first.tabs.find(({ kind }) => kind === "launcher-link");
    assert.equal(first.activeId, tab.id);
    assert.ok(
      await page.evaluate((id) => document.activeElement.id.endsWith("-tab-" + id), tab.id),
    );
    assert.equal(first.tabs.filter(({ kind }) => kind === "launcher-data").length, 1);
    assert.equal(first.tabs.length, 4, "Keep the settings launcher and both original tabs");
    await plus.click();
    if (!withoutCLI) {
      await launcher.getByRole("combobox").waitFor();
      assert.match(await launcher.locator("[data-console-choice]").innerText(), /Not saved/);
    }
    await open.click();
    await settle();
    assert.deepEqual(
      await page.evaluate(() => window.fixtureState),
      first,
      "Reuse a multi-instance view too",
    );
    await plus.click();
    await launcher.getByRole("searchbox").fill("fixture-data");
    await settle();
    assert.match(await open.innerText(), /1/);
    await open.click();
    await settle();
    assert.equal(await page.evaluate(() => window.fixtureState.activeId), "data-retained");
    assert.equal(await draft.inputValue(), "Work in progress");
    assert.deepEqual(
      await page.evaluate(() => [
        window.prefWrites.length,
        window.desktopWrites.length,
        window.ptyStarts.length,
        window.unmounts.length,
      ]),
      [0, 0, 0, 0],
    );
  }
}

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
      if (window.saveGate) return window.saveGate(appId, change);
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
  await checkStartupKeyboard(page, rows, jump, search, settle);
  await page.goto("http://panel-launcher.test/");
}

async function checkStartupKeyboard(page, rows, jump, search, settle) {
  const focused = (target) => target.evaluate((el) => el === document.activeElement);
  const holdEnter = async (target) => {
    await target.focus();
    await page.keyboard.down("Enter");
    await settle();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await settle();
  };
  await holdEnter(jump);
  assert.equal(await rows.locator("[aria-expanded=true]").count(), 0, "review only locates a row");
  const row = rows.first();
  const gui = row.getByRole("switch").first();
  const cli = row.getByRole("switch").last();
  await holdEnter(gui);
  assert.equal(await gui.isChecked(), true, "held Enter must toggle the GUI just once");
  await gui.press("Space");
  assert.equal(await gui.isChecked(), false);

  await page.evaluate(() => {
    window.checks = [];
    window.saveGate = async (appId, change) => {
      if (!change && window.damaged && appId === "fixture-data")
        return { revision: "damaged", needsReset: true, selection: null };
      if (!change) return { revision: "ready", selection: null };
      window.checks.push(change);
      return await new Promise((resolve, reject) => {
        window.finish = (fail) => {
          if (fail) return reject(new Error("PANEL_STARTUP_CONFLICT"));
          const selection = change.selection && { appId, version: "1.2.3", current: true };
          resolve({ revision: "next", selection });
        };
      });
    };
    window.dispatchEvent(new window.Event("focus"));
  });
  await settle();
  const finish = async (fail = false) => {
    await page.evaluate((failed) => window.finish(failed), fail);
    await settle();
  };
  await cli.focus();
  await page.keyboard.down("Enter");
  await settle();
  assert.ok(await cli.isDisabled());
  assert.ok(await focused(cli), "keep focus while saving the CLI preference");
  await page.keyboard.press("Space");
  await cli.evaluate((el) => el.click());
  assert.equal(await page.evaluate(() => window.checks.length), 1, "no second write while busy");
  await finish();
  assert.ok(await focused(cli));
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await settle();
  assert.equal(await page.evaluate(() => window.checks.length), 1);
  assert.ok(await cli.isChecked());
  await cli.press("Space");
  await finish(true);
  const refresh = row.getByRole("button", { name: /刷新设置/ });
  assert.ok(await focused(refresh), "a conflict should leave retry in reach");
  await refresh.press("Enter");
  await settle();
  assert.ok(await focused(cli), "return to the switch after retry");
  await cli.press("Space");
  await search.focus();
  await finish();
  assert.ok(await focused(search), "a late write cannot reclaim focus");
  assert.equal(await page.evaluate(() => window.checks.length), 3);
  await page.evaluate(() => {
    window.damaged = true;
    window.dispatchEvent(new window.Event("focus"));
  });
  const clear = row.getByRole("button", { name: /清除旧设置/ });
  await clear.press("Enter");
  await settle();
  assert.ok(await focused(clear));
  assert.ok(await clear.isDisabled());
  await page.keyboard.press("Space");
  await finish();
  assert.ok(await focused(cli), "return to the switch when the clear button disappears");
  assert.deepEqual(await page.evaluate(() => window.checks.slice(3)), [
    { expectedRevision: "damaged", selection: null },
  ]);
}

export async function checkPreferenceMirrors(page, settle) {
  await checkPendingChoiceOnReturn(page, settle);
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

async function checkPendingChoiceOnReturn(page, settle) {
  await page.goto("https://panel-launcher.test/");
  await page.setViewportSize({ width: 560, height: 650 });
  await page.evaluate(() => {
    const read = window.codeshell.panelConsolePreference;
    window.draftReads = 0;
    window.codeshell.panelConsolePreference = (...args) => {
      window.draftReads++;
      return read(...args);
    };
    window.renderFixture({ lang: "en", mode: "light", pane: 500, projectPath: "/draft" });
  });
  const plus = page.locator('[data-panel-action="new-tab"]');
  const notes = page.locator('[role="tab"][id$="-tab-notes-retained"]');
  const launcher = page.locator("[data-panel-launcher]");
  const selected = launcher.locator("[data-console-choice]");
  const save = launcher.getByRole("button", { name: "Save", exact: true });
  await plus.click();
  await launcher.locator("[data-panel-startup-settings]").click();
  const trigger = launcher.getByRole("combobox");
  await trigger.click();
  await page.getByRole("option", { name: /fixture-data/ }).click();
  assert.match(await selected.innerText(), /Not saved.*fixture-data/);
  await notes.click();
  await settle();
  const before = await page.evaluate(() => window.draftReads);
  await page.evaluate(() => window.dispatchEvent(new window.Event("focus")));
  await settle();
  assert.equal(await page.evaluate(() => window.draftReads), before);
  await plus.click();
  await trigger.waitFor();
  await settle();
  assert.equal(await selected.count(), 1, "Returning to startup settings lost the pending choice");
  assert.match(await selected.innerText(), /Not saved.*fixture-data/);
  assert.equal(await save.isEnabled(), true);
  assert.ok((await page.evaluate(() => window.draftReads)) > before);
  await notes.click();
  await page.evaluate(() => {
    window.pref = { revision: "external", selection: null, menu: true };
  });
  await plus.click();
  await trigger.waitFor();
  await settle();
  assert.equal(await selected.count(), 0);
  assert.match(await trigger.innerText(), /Ask at every launch/);
  assert.equal(await save.isEnabled(), false);
  assert.equal(await launcher.getByRole("alert").count(), 1);
  assert.deepEqual(
    await page.evaluate(() => [window.prefWrites.length, window.ptyStarts.length]),
    [0, 0],
  );
  // After an explicit save, the request owns the choice. A delayed
  // confirmation must not become a second draft on returning to this tab.
  await page.evaluate(() => {
    const read = window.codeshell.panelConsolePreference;
    window.codeshell.panelConsolePreference = async (...args) => {
      if (args[1]) await new Promise((resolve) => (window.finishSave = resolve));
      return read(...args);
    };
  });
  await trigger.click();
  await page.getByRole("option", { name: /fixture-data/ }).click();
  await save.click();
  await page.waitForFunction(() => !!window.finishSave);
  await notes.click();
  await page.evaluate(() => window.finishSave());
  await page.waitForFunction(() => window.prefWrites.length === 1);
  await plus.click();
  await trigger.waitFor();
  await settle();
  assert.equal(await selected.innerText(), "fixture-data · 1.2.3");
  assert.equal(await save.isEnabled(), false);
  assert.equal(await launcher.getByRole("alert").count(), 0);
  assert.deepEqual(
    await page.evaluate(() => [window.prefWrites.length, window.ptyStarts.length]),
    [1, 0],
  );
  await page.goto("http://panel-launcher.test/");
}
