/* global document, performance, window, requestAnimationFrame */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@cjhyy/code-shell-core";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedWorkbenchSessions,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated Node smoke runner");
assert.equal(process.argv.length, 3, "Pass a new evidence directory");
const evidence = resolve(process.argv[2]);
await mkdir(evidence, { mode: 0o700 });
const appDir = fileURLToPath(new URL("..", import.meta.url));
const background = "bench-background";
const bPrompt = "Continue the background send benchmark.";
const aPrompt = "Foreground benchmark draft";
const trials = 20;
function seed(root, cwd, bSize) {
  const manager = new SessionManager(root);
  const rows = [];
  for (let i = 0; i <= trials; i++) {
    const id = i === 0 ? background : "bench-foreground-" + i;
    const title = i === 0 ? "Benchmark background" : "Benchmark foreground " + i;
    const { state, transcript } = manager.create(cwd, "gpt-4o", "openai", id, null, "desktop");
    state.title = title;
    manager.saveState(state);
    for (let n = 0; n < (i === 0 ? bSize : 4); n++) {
      transcript.appendMessage(n % 2 === 0 ? "user" : "assistant", title + " history row " + n);
    }
    rows.push({
      id,
      engineSessionId: id,
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }
  return rows;
}
async function installProbe(page) {
  await page.evaluate((background) => {
    const p = (window.sendBenchmark = {
      writes: [],
      runs: [],
      paint: [],
      frames: 0,
      terminals: [],
      armed: null,
    });
    const stringify = JSON.stringify;
    JSON.stringify = function (value, ...args) {
      const serialized = stringify.call(this, value, ...args);
      if (
        Array.isArray(value?.messages) &&
        (value.sessionId === background ||
          value.messages[0]?.text?.startsWith("Benchmark background history row "))
      ) {
        p.writes.push({
          ms: performance.now(),
          bytes: new TextEncoder().encode(serialized).length,
          messages: value.messages.length,
        });
      }
      return serialized;
    };
    document.addEventListener(
      "keydown",
      (e) => {
        if (!p.armed || e.target?.tagName !== "TEXTAREA") return;
        if (e.key === "x") {
          const start = performance.now(),
            sample = p.armed;
          // A callback in the second frame brackets the first frame following
          // the input. This is an upper bound on event-to-paint.
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              if (e.target.value.endsWith("x"))
                p.paint.push({ sample, ms: performance.now() - start });
            }),
          );
        }
        if (e.key === "Enter" && !e.isComposing)
          p.sent = { id: p.armed, start: performance.now(), frames: p.frames };
      },
      true,
    );

    window.codeshell.onStreamEvent(({ sessionId, event }) => {
      if (sessionId === background && event.type === "text_delta") p.frames++;
      if (event.type === "session_started" && p.sent?.id === sessionId) {
        p.runs.push({ ...p.sent, end: performance.now(), acceptedFrame: p.frames });
        p.sent = null;
      }
      if (event.type === "turn_complete") p.terminals.push(sessionId);
    });
  }, background);
}
async function measure(bSize) {
  const isolated = await makeIsolatedElectronHome("codeshell-cross-session-");
  const cwd = join(isolated.codeShellHome, "no-repo");
  let app,
    provider,
    stop = false;
  try {
    await mkdir(cwd, { recursive: true });
    await seedOfflinePluginBootstrap(isolated.codeShellHome);
    const rows = seed(join(isolated.codeShellHome, "sessions"), cwd, bSize);
    provider = await startMockProviderServer({
      scriptResponse(body) {
        if (!body.stream) return;
        const content = JSON.stringify(body.messages.filter((message) => message.role === "user"));
        if (content?.includes(bPrompt))
          return {
            textChunks: Array.from({ length: 6000 }, (_, i) => "b" + i + " "),
            async afterChunk() {
              if (!stop) await delay(25);
            },
          };
        if (content?.includes(aPrompt)) return { textChunks: ["Foreground benchmark accepted."] };
      },
    });
    await writeFile(
      join(isolated.codeShellHome, "settings.json"),
      JSON.stringify({
        autoUpdates: false,
        credentials: [
          { id: "bench", catalogId: "openai", apiKey: "fixture", baseUrl: provider.baseUrl },
        ],
        modelConnections: [
          { id: "bench", catalogId: "openai", tag: "text", model: "gpt-4o", credentialId: "bench" },
        ],
        defaults: { text: "bench" },
      }),
      { mode: 0o600 },
    );
    const fixture = await prepareConfinedElectronFixture({
      appDir,
      isolated,
      origin: provider.origin,
    });
    app = await launchCodeShellElectron({
      appDir,
      ...isolated,
      env: { ...fixture.env, CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
      mainEntry: fixture.mainEntry,
      runtimeTimeoutMs: 150000,
    });
    const page = await findCodeShellWindow(app);
    await seedWorkbenchSessions(page, {
      __no_repo__: { sessions: rows, activeSessionId: rows[0].id },
    });
    await page.reload();
    const input = page.locator('textarea[aria-autocomplete="list"]:visible').last();
    const trust = page
      .getByRole("dialog")
      .filter({ hasText: cwd })
      .getByRole("button", { name: /^(仅查看|View only)/i });
    await page.addLocatorHandler(trust, (b) => b.click(), { times: 1 });
    await page.getByRole("button", { name: rows[0].title, exact: true }).click();
    await installProbe(page);
    await input.fill(bPrompt);
    await input.press("Enter");
    await fixture.assertWorker(app);
    await page.waitForFunction(() => window.sendBenchmark.frames >= 3);
    // The instrumentation must have seen a real save of B with its history.
    await page.waitForFunction(() => window.sendBenchmark.writes.length > 0);
    for (const row of rows.slice(1)) {
      await page.getByRole("button", { name: row.title, exact: true }).click();
      await page
        .getByText(row.title + " history row 3", { exact: true })
        .last()
        .waitFor();
      await page.evaluate((id) => {
        window.sendBenchmark.armed = id;
      }, row.engineSessionId);
      await input.fill(aPrompt);
      await input.press("x");
      await page.waitForFunction(
        (id) => window.sendBenchmark.paint.some((s) => s.sample === id),
        row.engineSessionId,
      );
      await input.press("Enter");
      await page.waitForFunction(
        (id) => window.sendBenchmark.runs.some((s) => s.id === id),
        row.engineSessionId,
      );
      await page.waitForFunction(
        (id) => window.sendBenchmark.terminals.includes(id),
        row.engineSessionId,
      );
      // Each trial uses the same four-message starting history. Release the
      // finished executor between trials, retaining the live background run.
      await page.evaluate((id) => window.codeshell.closeSession(id), row.engineSessionId);
    }
    const probe = await page.evaluate(() => ({ ...window.sendBenchmark }));
    assert(
      !probe.terminals.includes(background),
      "The background session must remain in flight throughout the foreground sends",
    );
    assert(probe.frames > probe.runs[0].frames && probe.runs.at(-1).frames > probe.runs[0].frames);
    const samples = probe.runs.map((r) => ({
      sessionId: r.id,
      sendToExecutorAckMs: r.end - r.start,
      keyToPaintUpperBoundMs: probe.paint.find((t) => t.sample === r.id).ms,
      backgroundSerializedBytes: probe.writes
        .filter((s) => s.ms >= r.start && s.ms <= r.end)
        .reduce((n, s) => n + s.bytes, 0),
    }));
    const p95 = (key) =>
      samples.map((s) => s[key]).sort((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1];
    const result = {
      backgroundMessages: bSize,
      foregroundHistoryMessages: 4,
      samples,
      backgroundFrames: probe.frames,
      observedBackgroundWrites: probe.writes,
      sendAckP95Ms: p95("sendToExecutorAckMs"),
      paintUpperBoundP95Ms: p95("keyToPaintUpperBoundMs"),
    };
    await writeFile(
      join(evidence, "background-" + bSize + ".json"),
      JSON.stringify(result, null, 2) + "\n",
      { flag: "wx" },
    );
    assert(
      probe.writes.some((row) => row.messages >= bSize),
      "The measured background history must have been loaded into the renderer",
    );
    assert.equal(samples.length, trials);
    assert(
      samples.every((s) => s.backgroundSerializedBytes === 0),
      "Foreground sends serialized the background transcript",
    );
    console.log(
      JSON.stringify({
        backgroundMessages: bSize,
        foregroundSends: trials,
        sendAckP95Ms: result.sendAckP95Ms,
        paintUpperBoundP95Ms: result.paintUpperBoundP95Ms,
        backgroundSerializedBytes: 0,
      }),
    );
    await page.evaluate((id) => window.codeshell.cancel(id), background);
  } catch (error) {
    const workbench = app && (await findCodeShellWindow(app).catch(() => null));
    if (workbench)
      console.error(
        "Workbench",
        (await workbench.locator("body").innerText()).slice(-1200),
        await workbench.evaluate(() => {
          const p = window.sendBenchmark;
          return (
            p && {
              frames: p.frames,
              armed: p.armed,
              sends: p.runs.length,
              terminals: p.terminals.length,
              writes: p.writes.length,
            }
          );
        }),
      );
    console.error("Fixture model requests", provider?.requests?.length);
    throw error;
  } finally {
    stop = true;
    await app?.close().catch(() => {});
    await provider?.close();
    await isolated.cleanup();
  }
}
for (const backgroundMessages of [64, 512]) await measure(backgroundMessages);
