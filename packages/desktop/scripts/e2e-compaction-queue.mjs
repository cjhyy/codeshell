import { registerFixtureSessions } from "./workbench-directory-fixture.mjs";
/* Run the actual composer, native worker and compact RPC against an isolated loopback provider. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@cjhyy/code-shell-core";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const isolated = await makeIsolatedElectronHome("codeshell-compact-queue-");
const appDir = fileURLToPath(new URL("..", import.meta.url));
const release = Promise.withResolvers();
const followup = "FE13 queued follow-up";
let armed = false;
let summarizing = false;
let delivered = 0;
let model, app;
try {
  model = await startMockProviderServer({
    scriptResponse: async (body) => {
      const messages = JSON.stringify(body.messages);
      if (messages.includes(followup)) delivered++;
      else if (armed && !summarizing) {
        summarizing = true;
        await release.promise;
        // A warm-up acknowledgement is too short to be a valid summary.
        return {
          scenario: "text",
          text: "The user and assistant reviewed the previous discussion across eighteen turns. The next step is to process the queued follow-up.",
        };
      }
      return {
        scenario: "text",
        text: messages.includes(followup)
          ? "Follow-up completed in the fixture."
          : "Warm-up completed in the fixture.",
      };
    },
  });
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  const connection = { id: "local-mock", catalogId: "deepseek" };
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [{ ...connection, apiKey: "fixture", baseUrl: model.baseUrl }],
      modelConnections: [
        { ...connection, tag: "text", model: "deepseek-v4-flash", credentialId: connection.id },
      ],
      defaults: { text: connection.id },
    }),
    { mode: 0o600 },
  );
  const manager = new SessionManager(join(isolated.codeShellHome, "sessions"));
  const cwd = join(isolated.codeShellHome, "no-repo");
  await mkdir(cwd, { recursive: true });
  const { state, transcript } = manager.create(
    cwd,
    "deepseek-v4-flash",
    "deepseek",
    "compact-queue-engine",
    null,
    "desktop",
  );
  state.title = "Compact queue fixture";
  // A persisted native session needs its exact connection to resume without a model picker.
  state.modelConnectionId = connection.id;
  assert.ok(manager.saveState(state));
  for (let i = 0; i < 18; ++i) {
    transcript.appendMessage("user", `FE13 seed ${i}: ` + "Previous discussion. ".repeat(50));
    transcript.appendMessage("assistant", `FE13 seed answer ${i}.`);
  }
  // The page shows the recorded turn; the summary is made from the transcript above.
  const turn = { user: "FE13 seed 17", assistant: "FE13 seed answer 17." };
  await registerFixtureSessions(isolated.codeShellHome, [{ id: state.sessionId, turn }]);
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: fixture.env,
    mainEntry: fixture.mainEntry,
  });
  const page = await findCodeShellWindow(app);
  page.setDefaultTimeout(15_000);
  const rowLabel = page.getByText(state.title, { exact: true }).first();
  await chooseViewOnlyIfPrompted(page, 2500);
  await rowLabel.click();
  await chooseViewOnlyIfPrompted(page, 1500);
  const input = page.locator("textarea:visible").first();
  await page.getByText("FE13 seed answer 17.", { exact: true }).first().waitFor();
  await input.fill("Prepare the fixture for compaction");
  await input.press("Enter");
  assert.ok((await fixture.assertWorker(app)).workerCreated);
  await page.getByText("Warm-up completed in the fixture.", { exact: true }).last().waitFor();
  await page.getByRole("button", { name: /^(停止|Stop)$/ }).waitFor({ state: "hidden" });
  armed = true;
  await input.fill("/compact");
  const compactOption = page.getByRole("option").filter({ hasText: "/compact" }).first();
  await compactOption.click();
  const status = page.getByRole("status").filter({ hasText: /正在压缩上下文|Compacting context/i });
  await status.waitFor();
  for (let i = 0; !summarizing && i < 200; i++) await delay(50);
  assert.ok(summarizing, "the actual worker reached the summary provider");
  await input.fill(followup);
  await input.press("Enter");
  await page.getByText(followup, { exact: true }).first().waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(delivered, 0);
  assert.ok(await status.isVisible());
  const outcome = page.getByText(/^(已压缩：|Context compacted: )/);
  assert.equal(await outcome.count(), 0);
  release.resolve();
  await outcome.waitFor();
  assert.equal(await outcome.count(), 1);
  await status.waitFor({ state: "hidden" });
  for (let i = 0; delivered === 0 && i < 300; i++) await delay(50);
  assert.equal(delivered, 1);
  await page.getByText("Follow-up completed in the fixture.", { exact: true }).first().waitFor();
  assert.equal(delivered, 1);
  const saved = new SessionManager(join(isolated.codeShellHome, "sessions")).resume(
    state.sessionId,
  );
  assert.equal(
    saved.transcript
      .toMessages()
      .filter(
        (message) => message.role === "user" && JSON.stringify(message.content).includes(followup),
      ).length,
    1,
  );
  console.log(
    "PASS: a submitted follow-up stayed queued while the real compaction RPC awaited the model, then reached the same session once.",
  );
} finally {
  release.resolve();
  try {
    await app?.close();
  } finally {
    await model?.close();
    await isolated.cleanup();
  }
}
