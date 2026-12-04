/* Actual Focus UI, Main authorization, and storage-thread file across a cold start. */
/* global window */
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { startMockProviderServer } from "./mock-provider-server.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  navigateSettingsMenu,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-focus-items-");
isolated.home = await realpath(isolated.home);
isolated.codeShellHome = join(isolated.home, ".code-shell");
isolated.userDataDir = join(isolated.home, "electron-user-data");
const titles = [
  "Focus fixture development",
  "Focus fixture platform verification",
  "Focus fixture final approval",
];
let app, model, fixture;
let summaryRequests = 0;
async function launch() {
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: fixture.env,
    mainEntry: fixture.mainEntry,
  });
  const win = await findCodeShellWindow(app);
  const trust = win.getByRole("button", { name: /仅查看|View only/i });
  if (
    await trust.waitFor({ timeout: 4000 }).then(
      () => true,
      () => false,
    )
  )
    await trust.click();
  await navigateSettingsMenu(win, "Focus", { activity: true });
  await win.getByRole("heading", { name: "Focus", exact: true }).waitFor();
  return win;
}
try {
  model = await startMockProviderServer({
    scriptResponse(body) {
      const system = body.messages.find((message) => message.role === "system")?.content;
      if (
        typeof system !== "string" ||
        !system.includes("Summarize work from the supplied JSON facts")
      )
        return;
      summaryRequests++;
      assert((body.max_tokens ?? 512) <= 512);
      assert(!body.tools?.length);
      const input = JSON.parse(
        body.messages.findLast((message) => message.role === "user").content,
      );
      if (!input.items.length)
        return {
          text: JSON.stringify({
            summaries: [],
            suggestions: [
              {
                title: "Fixture suggested",
                taskKeys: input.candidates.slice(0, 2).map((candidate) => candidate.key),
              },
            ],
          }),
        };
      return {
        text: JSON.stringify({
          suggestions: [],
          summaries: input.items.flatMap((item) =>
            item.sources.length
              ? [{ itemId: item.id, text: "Fixture summary", evidence: [item.sources[0].key] }]
              : [],
          ),
        }),
      };
    },
  });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [
        { id: "offline", catalogId: "deepseek", apiKey: "fixture", baseUrl: model.baseUrl },
      ],
      modelConnections: [
        {
          id: "offline",
          catalogId: "deepseek",
          model: "deepseek-v4-flash",
          tag: "text",
          credentialId: "offline",
        },
      ],
      defaults: { text: "offline" },
    }),
    { mode: 0o600 },
  );
  fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  for (const [index, title] of titles.entries()) {
    const id = "focus-fixture-" + index;
    const dir = join(isolated.codeShellHome, "sessions", id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({
        sessionId: id,
        parentSessionId: null,
        title,
        cwd: isolated.home,
        startedAt: Date.now() - index,
        origin: "desktop",
        status: "completed",
        messages: [],
      }),
    );
    await writeFile(join(dir, "transcript.jsonl"), "");
  }
  let win = await launch();
  await win.getByRole("button", { name: "Fixture suggested", exact: true }).waitFor();
  assert.equal(summaryRequests, 1);

  for (const title of titles)
    await win.getByRole("checkbox", { name: title, exact: true }).check({ timeout: 8000 });
  await win.getByRole("textbox", { name: /事项名称|Item name/ }).fill("Fixture release");
  await win.getByRole("button", { name: /^新建$|^Create$/ }).click();
  await win.getByRole("heading", { name: "Fixture release", exact: true }).waitFor();
  for (const title of titles)
    await win
      .locator("[data-focus-source-row]")
      .getByRole("button", { name: title, exact: true })
      .waitFor();
  const before = await win.evaluate(
    async () => (await window.codeshell.taskInbox.focus({ type: "list" })).items[0],
  );
  assert.equal(before.taskKeys.length, 3);
  assert.equal(before.completed, false);
  assert.equal(summaryRequests, 1, "Editing Focus does not automatically dispatch a second batch");
  await win.getByRole("button", { name: /更新摘要|Update summary/ }).click();
  await win.getByText("Fixture summary", { exact: true }).waitFor();
  assert.equal(summaryRequests, 2);

  await win.getByRole("textbox", { name: /验收项|Acceptance checks/ }).fill("Verify distribution");
  await win.getByRole("button", { name: /添加验收项|Add check/ }).click();
  await win.getByRole("checkbox", { name: "Verify distribution" }).waitFor();
  const removal = win
    .locator("[data-focus-source-row]")
    .getByRole("button", { name: titles[0], exact: true })
    .locator("..")
    .getByRole("button", { name: /^移出$|^Remove$/ });
  await removal.click();
  await win
    .locator("[data-focus-source-row]")
    .getByRole("button", { name: titles[0], exact: true })
    .waitFor({ state: "hidden" });
  await app.close();
  app = undefined;
  win = await launch();
  await win.getByRole("button", { name: /Fixture release/ }).click();
  await win.getByRole("checkbox", { name: "Verify distribution" }).waitFor();
  const after = await win.evaluate(
    async () => (await window.codeshell.taskInbox.focus({ type: "list" })).items[0],
  );
  assert.equal(after.taskKeys.length, 2);
  assert.equal(after.excludedTaskKeys.length, 1);
  assert.equal(after.completed, false);
  const openTitle = titles.find((_, index) =>
    after.taskKeys.includes("session:focus-fixture-" + index),
  );
  assert(openTitle);
  await win
    .locator("[data-focus-source-row]")
    .getByRole("button", { name: openTitle, exact: true })
    .click();
  await win.getByRole("heading", { name: "Focus", exact: true }).waitFor({ state: "hidden" });
  console.log(
    "PASS: Focus preserved three linked sessions, its checklist and an exclusion across a cold start; native navigation and bounded model suggestions passed with a loopback provider",
  );
} finally {
  await app?.close();
  await model?.close();
  await isolated.cleanup();
}
