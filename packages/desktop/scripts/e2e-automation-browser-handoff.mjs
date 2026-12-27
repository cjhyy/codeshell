/* Scheduled Engine and native browser with a loopback provider and synthetic login. */
/* global window */
import assert from "node:assert/strict";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  PAGE_PERMISSIONS,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-scheduled-browser-");
const jobMarker = "Scheduled browser handoff fixture";
const observedMarker = "Verified schedule marker";
const attempts = [];
const logs = [];
let app, model, win;
try {
  model = await startMockProviderServer({
    fixtureHtml: `<!doctype html><title>Scheduled verification</title><main>
      <label>Verification code<input type="password" autocomplete="one-time-code"></label>
      <button onclick="document.querySelector('main').innerHTML='<button>${observedMarker}</button>'">Finish verification</button></main>`,
    scriptResponse: async (body) => {
      if (!body.tools?.length || !JSON.stringify(body.messages).includes(jobMarker)) return;
      const history = JSON.stringify(body.messages);
      attempts.push(history);
      if (attempts.length === 1)
        return {
          toolCall: {
            id: "scheduled_discover",
            toolName: "ToolSearch",
            args: { query: "select:browser_navigate,browser_observe" },
          },
        };
      if (attempts.length === 2)
        return {
          toolCall: {
            id: "scheduled_nav",
            toolName: "browser_navigate",
            args: { url: model.origin + "/fixture" },
          },
        };
      if (attempts.length === 3) {
        await delay(1300);
        return {
          toolCall: {
            id: "scheduled_snapshot",
            toolName: "browser_observe",
            args: { mode: "snapshot" },
          },
        };
      }
      return { text: "Scheduled browser finished" };
    },
  });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [
        { id: "local", catalogId: "deepseek", apiKey: "fixture", baseUrl: model.baseUrl },
      ],
      modelConnections: [
        {
          id: "local",
          catalogId: "deepseek",
          model: "deepseek-v4-flash",
          tag: "text",
          credentialId: "local",
        },
      ],
      defaults: { text: "local" },
    }),
    { mode: 0o600 },
  );
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: {
      ...fixture.env,
      ...(process.platform === "darwin" ? { CODESHELL_E2E_MOCK_KEYCHAIN: "1" } : {}),
    },
    mainEntry: fixture.mainEntry,
  });
  for (const stream of [app.process().stdout, app.process().stderr])
    stream?.on("data", (chunk) => {
      logs.push(String(chunk));
      if (logs.length > 100) logs.shift();
    });
  win = await findCodeShellWindow(app);
  await win.evaluate(() => {
    window.__scheduled = { sessions: [], events: [], status: [] };
    window.codeshell.onDesktopHostStatus((s) => window.__scheduled.status.push(s));
    window.codeshell.onAutomationSession((meta) => window.__scheduled.sessions.push(meta));
    window.codeshell.onStreamEvent((env) => window.__scheduled.events.push(env));
  });
  await win.waitForFunction(() => window.__scheduled.status.at(-1) === "ready");
  async function waitForLogin() {
    const job = await win.evaluate(
      (prompt) =>
        window.codeshell.createAutomation({
          name: "Browser verification",
          schedule: "1s",
          once: true,
          prompt,
          permissionLevel: "full",
          browser: true,
        }),
      jobMarker,
    );
    const session = await win.waitForFunction(
      (id) => window.__scheduled.sessions.find((s) => s.cronJobId === id),
      job.id,
      { timeout: 30000 },
    );
    const { sessionId } = await session.jsonValue();
    let preview;
    const deadline = Date.now() + 10000;
    while (!preview?.thumbnail) {
      assert(Date.now() < deadline, "Host did not save a JPEG for the scheduled navigation");
      preview = await win.evaluate(
        (id) => window.codeshell.browserActivity(id, ["scheduled_nav"]),
        sessionId,
      );
      if (!preview?.thumbnail) await delay(75);
    }
    assert.equal(preview.title, "Scheduled verification");
    assert.equal(preview.url, model.origin + "/fixture");
    assert.equal(Buffer.from(preview.thumbnail, "base64").readUInt16BE(), 0xffd8);
    assert(
      !attempts.some((history) => history.includes(preview.thumbnail)),
      "UI thumbnail cannot enter the model's browser history",
    );
    const found = await win.waitForFunction(
      (id) =>
        window.__scheduled.events.find(
          (env) =>
            env.sessionId === id && env.event.result?.result?.startsWith("Browser handoff: "),
        )?.event.result.result,
      sessionId,
      { timeout: 30000 },
    );
    const receipt = JSON.parse((await found.jsonValue()).slice("Browser handoff: ".length));
    assert.equal(receipt.state, "waiting");
    assert.equal(receipt.reason, "login");
    assert.equal(receipt.url, model.origin + "/fixture");
    assert.equal(
      await win.evaluate(
        ({ sessionId, id }) =>
          window.codeshell.browserTakeover(sessionId + "-foreign", id, "return").catch((error) => {
            if (/ENOENT|unknown session|not authorized/i.test(error.message)) return null;
            throw error;
          }),
        { sessionId, id: receipt.id },
      ),
      null,
    );
    const browser = app.windows().findLast((page) => page.url() === receipt.url);
    assert(browser, "Job's original browser must be open");
    assert(
      await (await app.browserWindow(browser)).evaluate((win) => win.isVisible()),
      "Human needs the visible job window",
    );
    assert.equal(
      await browser.evaluate(PAGE_PERMISSIONS),
      "denied,denied",
      "The job's page got permissions nobody granted",
    );
    return { sessionId, receipt, browser };
  }
  const { sessionId, receipt, browser } = await waitForLogin();
  await browser.getByLabel("Verification code").fill("fixture-passcode");
  await browser.getByRole("button", { name: "Finish verification" }).click();
  await delay(1200);
  assert.equal(attempts.length, 3, "No provider request may start while the user owns the browser");
  const returned = await win.evaluate(
    ({ sessionId, id }) => window.codeshell.browserTakeover(sessionId, id, "return"),
    { sessionId, id: receipt.id },
  );
  assert.equal(returned?.state, "returned");
  await win.waitForFunction(
    (id) =>
      window.__scheduled.events.some(
        (env) => env.sessionId === id && env.event.type === "turn_complete",
      ),
    sessionId,
    { timeout: 30000 },
  );
  assert.equal(attempts.length, 4);
  assert(
    attempts[3].includes(observedMarker),
    "Resumed model received the post-verification observation",
  );
  assert(
    !attempts[3].includes("fixture-passcode"),
    "The synthetic code must stay out of model history",
  );
  const { frames } = readOutputJournal(join(isolated.codeShellHome, "sessions"), sessionId);
  assert.equal(frames.filter((f) => f.event.type === "session_started").length, 1);
  assert(
    frames.some(
      (f) =>
        f.event.type === "background_agent_completed" &&
        f.event.agentId === "browser-handoff-" + receipt.id &&
        f.event.status === "completed",
    ),
  );
  assert(
    frames.some(
      (f) => f.event.type === "text_delta" && f.event.text.includes("Scheduled browser finished"),
    ),
  );
  console.log(
    "PASS: scheduled login parked the same Engine, revealed its own Chromium window, and resumed once with a fresh observation and a durable completion",
  );
  attempts.length = 0;
  const closed = await waitForLogin();
  assert.notEqual(closed.sessionId, sessionId);
  await closed.browser.close();
  await win.waitForFunction(
    ({ sessionId, id }) =>
      window.__scheduled.events.some(
        (env) =>
          env.sessionId === sessionId &&
          env.event.type === "background_agent_completed" &&
          env.event.agentId === "browser-handoff-" + id &&
          env.event.status === "cancelled",
      ),
    { sessionId: closed.sessionId, id: closed.receipt.id },
    { timeout: 30000 },
  );
  await win.waitForFunction(
    (id) =>
      window.__scheduled.events.some(
        (env) => env.sessionId === id && env.event.type === "turn_complete",
      ),
    closed.sessionId,
    { timeout: 30000 },
  );
  assert.equal(
    attempts.length,
    3,
    "Closing the job window must stop before the next provider request",
  );
  console.log("PASS: closing the second job's native window cancelled only its waiting run");
} catch (error) {
  console.error(logs.join("").slice(-1500));
  console.error(
    "Model calls",
    attempts.length,
    JSON.parse(attempts.at(-1) || "[]")
      .filter((m) => m.role === "tool")
      .map((m) => JSON.stringify(m).slice(0, 420)),
  );
  if (win)
    console.error(
      "Session events",
      await win
        .evaluate(() =>
          window.__scheduled?.events
            .map(({ event: e }) => [
              e.type,
              JSON.stringify(e.result)?.slice(0, 260),
              e.error?.slice?.(0, 120),
            ])
            .slice(-25),
        )
        .catch(() => []),
    );
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await model?.close();
    await isolated.cleanup();
  }
}
