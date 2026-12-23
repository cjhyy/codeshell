/* Real workbench, utility, stdio worker, journal and approval authority. */
/* global document, window */
import { createWorkbenchDraft } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";
import { discoveredFixtureCall } from "./operation-tool-discovery-fixture.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-host-agent-e2e-");
const textTurn = "codeshell direct stream fixture";
const questionTurn = "codeshell restored question fixture";
const questionLabel = "Keep the fixture running?";
const manualCommand = "touch host-manual-approval.txt";
const expectedText = "The plain streaming smoke response completed.";
let providerReached = false;
let providerPhase = "text";
const releaseProvider = Promise.withResolvers();
const releaseSuffix = Promise.withResolvers();
const crashReached = Promise.withResolvers();
const finishCrashedResponse = Promise.withResolvers();
let app, model, win;
const processLog = [];
async function waitFor(check, message, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(message);
}

async function observe() {
  await win.evaluate(() => {
    window.__agentProbe = { events: [], states: [], lifecycle: [] };
    window.codeshell.onAgentLifecycle((value) => window.__agentProbe.lifecycle.push(value));
    window.codeshell.onDesktopHostStatus((value) => window.__agentProbe.states.push(value));
    window.codeshell.onStreamEvent((env) =>
      window.__agentProbe.events.push({ env, at: Date.now() }),
    );
  });
  await win.waitForFunction(() => window.__agentProbe.states.at(-1) === "ready");
}

async function acceptedTurn(sessionId) {
  await win.waitForFunction(() => window.__agentProbe.result || window.__agentProbe.error);
  const { result, error } = await win.evaluate(() => ({
    result: window.__agentProbe.result, error: window.__agentProbe.error,
  }));
  assert.equal(error, undefined);
  assert.equal(result?.ok, true);
  assert.equal(result.accepted, true);
  assert.equal(result.receipt.status, "accepted");
  assert.equal(result.receipt.sessionId, sessionId);
  assert.equal(result.receipt.inputId, sessionId + "-input");
  assert.ok(result.turnId);
  assert.equal(result.turnId, result.receipt.turnId);
  return result.turnId;
}

async function run(prompt, sessionId, cwd, options = {}) {
  await win.evaluate(
    ({ prompt, sessionId, cwd, options }) => {
      // The UI can reload during a turn. Record only the response on this document.
      void window.codeshell
        .run(prompt, {
          sessionId,
          cwd,
          model: "local-mock",
          clientMessageId: sessionId + "-input",
          ...options,
        })
        .then(
          (result) => {
            window.__agentProbe.result = result;
          },
          (error) => {
            window.__agentProbe.error = String(error);
          },
        );
    },
    { prompt, sessionId, cwd, options },
  );
}

try {
  model = await startMockProviderServer({
    scriptResponse: async (body) => {
      const messages = body.messages ?? [];
      if (providerPhase === "worker-crash" && body.stream) {
        return {
          textChunks: ["before worker exit", "after exit"],
          afterChunk: async (i) => {
            if (i === 0) {
              crashReached.resolve();
              await finishCrashedResponse.promise;
            }
          },
        };
      }
      if (providerPhase === "worker-recovered" && body.stream)
        return { textChunks: ["Replacement worker completed."] };
      if (providerPhase === "text") {
        providerReached = true;
        await releaseProvider.promise;
        return { afterChunk: (index) => (index === 0 ? releaseSuffix.promise : undefined) };
      }
      if (providerPhase === "manual-approval") {
        if (
          messages.some(
            (message) => message.role === "tool" && message.tool_call_id === "fixture-manual",
          )
        )
          return { scenario: "tool-call" };
        const discovered = messages.find(
          (message) =>
            message.role === "tool" && message.tool_call_id === "fixture-manual-discover",
        );
        return {
          scenario: "tool-call",
          toolCall: discoveredFixtureCall(
            body.tools?.map((tool) => tool.function.name) ?? [],
            discovered,
            { id: "fixture-manual", toolName: "Bash", args: { command: manualCommand } },
            "fixture-manual-discover",
          ),
        };
      }
      if (
        messages.some(
          (message) => message.role === "tool" && message.tool_call_id === "fixture-question",
        )
      )
        return { scenario: "tool-call" };
      const discovery = messages.find(
        (message) => message.role === "tool" && message.tool_call_id === "fixture-discover",
      );
      const call = discoveredFixtureCall(
        body.tools?.map((tool) => tool.function.name) ?? [],
        discovery,
        { id: "fixture-question", toolName: "AskUserQuestion", args: { question: questionLabel } },
        "fixture-discover",
      );
      return { scenario: "tool-call", toolCall: call };
    },
  });
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: model.origin,
    enableWorkerCrash: true,
  });
  const cwd = join(isolated.codeShellHome, "no-repo");
  await mkdir(cwd, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [
        { id: "local-mock", catalogId: "deepseek", apiKey: "fixture", baseUrl: model.baseUrl },
      ],
      modelConnections: [
        {
          id: "local-mock",
          catalogId: "deepseek",
          tag: "text",
          model: "deepseek-v4-flash",
          credentialId: "local-mock",
        },
      ],
      defaults: { text: "local-mock" },
    }),
    { mode: 0o600 },
  );
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: fixture.env,
    mainEntry: fixture.mainEntry,
    runtimeTimeoutMs: 155_000,
  });
  for (const stream of [app.process().stdout, app.process().stderr])
    stream?.on("data", (data) => {
      processLog.push(String(data));
      if (processLog.length > 160) processLog.shift();
    });
  win = await findCodeShellWindow(app);
  await observe();
  const textSession = await createWorkbenchDraft(win);
  await run(textTurn, textSession, cwd);
  const custody = await fixture.assertWorker(app);
  assert(custody.workerCreated);
  await waitFor(() => providerReached, "Provider did not receive the real worker turn");
  const marker = join(isolated.home, "main-paused");
  const nativeWindow = await app.browserWindow(win);
  const measure = nativeWindow.evaluate(async (_window, marker) => {
    const begin = Date.now();
    process.getBuiltinModule("node:fs").writeFileSync(marker, "", { mode: 0o600 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2800);
    return { begin, end: Date.now() };
  }, marker);
  await waitFor(
    () =>
      access(marker).then(
        () => true,
        () => false,
      ),
    "Main did not enter the fixture pause",
  );
  releaseProvider.resolve();
  const pause = await measure;
  await nativeWindow.dispose();
  await win.waitForFunction(
    (id) =>
      window.__agentProbe.events.some(
        ({ env }) => env.sessionId === id && env.event.type === "text_delta",
      ),
    textSession,
  );
  const first = await win.evaluate(
    (id) =>
      window.__agentProbe.events.find(
        ({ env }) => env.sessionId === id && env.event.type === "text_delta",
      ),
    textSession,
  );
  assert.equal(first.env.event.outputCursor, undefined, "Live text goes out before its journal");
  assert.ok(
    Number.isSafeInteger(first.env.seq) && first.env.epoch,
    "Live text belongs to a Host snapshot sequence",
  );
  // The quiet-run timer journals the shown prefix and announces where it ends.
  await win.waitForFunction(
    (id) =>
      window.__agentProbe.events.some(
        ({ env }) => env.sessionId === id && env.event.type === "output_checkpoint",
      ),
    textSession,
  );
  const shown = await win.evaluate((id) => {
    const rows = window.__agentProbe.events.filter(({ env }) => env.sessionId === id);
    const at = rows.findIndex(({ env }) => env.event.type === "output_checkpoint");
    return {
      text: rows
        .slice(0, at)
        .filter(({ env }) => env.event.type === "text_delta")
        .map(({ env }) => env.event.text)
        .join(""),
      checkpoint: rows[at].env,
    };
  }, textSession);
  const firstCursor = shown.checkpoint.event.outputCursor;
  assert.ok(firstCursor, "The checkpoint carries the durable cursor of the shown text");
  assert(expectedText.startsWith(shown.text) && shown.text !== expectedText);
  const direct = first.at >= pause.begin && first.at < pause.end;
  // Drop the document with its outstanding agent/run and release the retained
  // provider suffix before installing this test's next live listener.
  await win.reload({ waitUntil: "domcontentloaded" });
  releaseSuffix.resolve();
  await observe();
  await waitFor(
    () =>
      win.evaluate(
        async (id) =>
          (await window.codeshell.subscribeSession(id, 0)).events.some(
            (row) => row.event.type === "turn_complete",
          ),
        textSession,
      ),
    "The worker did not finish the reloaded session",
  );
  // The renderer reads through the Host v3 reader; the journal is read directly.
  const sessions = join(isolated.codeShellHome, "sessions");
  const missed = {
    snapshot: await win.evaluate(({ id, seq }) => window.codeshell.subscribeSession(id, seq), {
      id: textSession,
      seq: shown.checkpoint.seq,
    }),
    page: readOutputJournal(sessions, textSession, { after: firstCursor }),
  };
  const suffix = missed.page.frames
    .filter((frame) => frame.event?.type === "text_delta")
    .map((frame) => frame.event.text)
    .join("");
  assert.equal(shown.text + suffix, expectedText);
  assert(
    !missed.page.frames.some((frame) => frame.cursor === firstCursor),
    "The replay cursor is exclusive",
  );
  assert.equal(
    missed.snapshot.events
      .filter((row) => row.event.type === "text_delta")
      .map((row) => row.event.text)
      .join(""),
    suffix,
  );
  assert(
    missed.page.frames.some((frame) => frame.cursor === missed.snapshot.outputCursor),
    "Journal covered the snapshot tail",
  );
  providerPhase = "question";
  const questionSession = await createWorkbenchDraft(win);
  await app.evaluate(({ ipcMain }, id) => {
    globalThis.__legacyAgentCommands = [];
    ipcMain.prependListener("agent:msg", (_event, line) => {
      const msg = JSON.parse(line);
      if (msg.params?.sessionId === id) globalThis.__legacyAgentCommands.push(msg.method);
    });
  }, questionSession);
  await run(questionTurn, questionSession, cwd);
  await fixture.assertWorker(app);
  let initialApproval;
  await waitFor(async () => {
    initialApproval = await win.evaluate(
      async (id) =>
        (await window.codeshell.getPendingApprovals()).find((row) => row.sessionId === id),
      questionSession,
    );
    return initialApproval;
  }, "The worker did not request its fixture question");
  assert.equal(initialApproval.request.toolName, "__ask_user__");
  const next = app.waitForEvent("window", { timeout: 15000 });
  await win.evaluate(() => window.codeshell.newWindow());
  const other = await next;
  await other.waitForFunction(() => !!window.codeshell?.onDesktopHostStatus);
  await other.evaluate(() =>
    window.codeshell.onDesktopHostStatus((value) => {
      window.__otherHostStatus = value;
    }),
  );
  await other.waitForFunction(() => window.__otherHostStatus === "ready");
  const foreign = await other.evaluate(async (id) => {
    try {
      const response = await window.codeshell.unsteer(id, "unused");
      return response?.error?.code;
    } catch (error) {
      return String(error);
    }
  }, questionSession);
  assert.match(
    String(foreign),
    /-32010|revok/i,
    "Another workbench cannot change the owner's pending turn",
  );
  assert.equal(
    (await other.evaluate(() => window.codeshell.getPendingApprovals())).some(
      (x) => x.sessionId === questionSession,
    ),
    false,
  );

  await win.reload({ waitUntil: "domcontentloaded" });
  await observe();
  const recovered = {
    ...(await win.evaluate(
      async ({ textSession, questionSession }) => {
        const snapshot = await window.codeshell.subscribeSession(textSession, 0);
        const pending = (await window.codeshell.getPendingApprovals()).filter(
          (row) => row.sessionId === questionSession,
        );
        return { snapshot, pending };
      },
      { textSession, questionSession },
    )),
    after: readOutputJournal(sessions, textSession, { after: missed.snapshot.outputCursor }),
  };
  assert.equal(
    recovered.snapshot.events
      .filter((row) => row.event.type === "text_delta")
      .map((row) => row.event.text)
      .join(""),
    expectedText,
  );
  // A trailing usage or accounting frame can legitimately follow turn_complete.
  assert(
    recovered.after.frames.every(
      (frame) =>
        frame.cursor !== missed.snapshot.outputCursor &&
        frame.event?.type !== "text_delta" &&
        frame.event?.type !== "turn_complete",
    ),
    "Resuming at the completed turn cannot repeat content or completion",
  );
  assert.deepEqual(
    recovered.pending.map((row) => row.requestId),
    [initialApproval.requestId],
  );
  await win.evaluate(
    ({ id, requestId }) => window.codeshell.approve(id, requestId, "approve", undefined, "yes"),
    { id: questionSession, requestId: initialApproval.requestId },
  );
  await waitFor(
    () =>
      win.evaluate(
        async (id) =>
          !(await window.codeshell.getPendingApprovals()).some((row) => row.sessionId === id),
        questionSession,
      ),
    "The answered question remained pending",
  );
  await win.waitForFunction(
    (id) =>
      window.__agentProbe.events.some(
        ({ env }) => env.sessionId === id && env.event.type === "turn_complete",
      ),
    questionSession,
  );
  assert.deepEqual(
    await app.evaluate(() => globalThis.__legacyAgentCommands),
    [],
    "Workbench run/approval must not use legacy worker IPC",
  );
  assert(direct, "No text arrived on the workbench port during the Main pause");
  console.log(
    "PASS: real worker streams while Main is busy and resumes exactly the withheld suffix across a document reload",
  );
  console.log(
    "PASS: workbench reload rejoins the journal tail and restores exactly one actionable worker question",
  );

  // A person approves a real worker request on the approvals page, as the user does.
  providerPhase = "manual-approval";
  await win.evaluate(() => {
    delete window.__agentProbe.result;
    delete window.__agentProbe.error;
  });
  const manualSession = await createWorkbenchDraft(win);
  await run("Run the manual approval fixture.", manualSession, cwd, { permissionMode: "default" });
  let manualApproval;
  await waitFor(async () => {
    manualApproval = await win.evaluate(
      async (id) =>
        (await window.codeshell.getPendingApprovals()).find((row) => row.sessionId === id),
      manualSession,
    );
    return manualApproval;
  }, "The worker did not ask to run the manual approval fixture");
  assert.equal(manualApproval.request.toolName, "Bash");
  await chooseViewOnlyIfPrompted(win);
  await win.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  const palette = win.getByRole("dialog", { name: "命令面板", exact: true });
  await palette.getByRole("combobox").fill("审批记录");
  await palette.getByRole("option", { name: "审批记录", exact: true }).click();
  await palette.waitFor({ state: "hidden" });
  const approvalsPage = win.locator("[data-approvals-page]");
  await approvalsPage.getByRole("heading", { name: "审批记录", level: 1, exact: true }).waitFor();
  await approvalsPage
    .getByRole("region", { name: /^等你处理/ })
    .getByRole("listitem")
    .filter({ hasText: manualCommand })
    .getByRole("button", { name: "仅本次批准", exact: true })
    .click();
  await waitFor(
    () =>
      win.evaluate(
        async (id) =>
          !(await window.codeshell.getPendingApprovals()).some((row) => row.sessionId === id),
        manualSession,
      ),
    "The manually approved request remained pending",
  );
  await win.waitForFunction(
    (id) =>
      window.__agentProbe.events.some(
        ({ env }) => env.sessionId === id && env.event.type === "turn_complete",
      ),
    manualSession,
  );
  // Reception and completion are independent. Check both for this exact turn.
  const manualTurn = await acceptedTurn(manualSession);
  const endings = await win.evaluate(({ id, runId }) =>
    window.__agentProbe.events.filter(({ env }) =>
      env.sessionId === id && env.event.runId === runId && !env.event.agentId &&
      env.event.type === "turn_complete").map(({ env }) => env.event.reason),
    { id: manualSession, runId: manualTurn },
  );
  assert.deepEqual(endings, ["completed"], "The approved turn completed exactly once");
  const records = approvalsPage
    .getByRole("region", { name: "历史", exact: true })
    .locator("[data-approval-record]");
  const manualRecord = records.filter({ hasText: manualCommand });
  await manualRecord.waitFor();
  const manualRow = await manualRecord.innerText();
  for (const expected of ["已批准", "本机", "Bash"])
    assert.ok(manualRow.includes(expected), `The manual record shows ${expected}: ${manualRow}`);
  // The question earlier was answered positionally, without the window's manual
  // marker, as automatic answers are: it is not in the log.
  const logged = await win.evaluate(() => window.codeshell.approvalLog.list({ limit: 500 }));
  assert.deepEqual(
    logged.records.map((row) => [
      row.result,
      row.via.kind,
      row.sessionId,
      row.requestId,
      row.toolName,
    ]),
    [["approved", "desktop", manualSession, manualApproval.requestId, "Bash"]],
    "Only the decision a person made on the page is recorded",
  );
  assert.equal(await records.count(), 1);
  console.log(
    "PASS: a person's approval on the approvals page is recorded by the Host and shown; a positional answer is not",
  );
  providerPhase = "worker-crash";
  const broken = await createWorkbenchDraft(win);
  await win.evaluate(() => {
    delete window.__agentProbe.result;
    delete window.__agentProbe.error;
  });
  await run("Hold the synthetic response.", broken, cwd);
  const beforeCrash = await fixture.assertWorker(app);
  await Promise.race([
    crashReached.promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error("Worker never reached the fixture")), 15000).unref(),
    ),
  ]);
  const brokenTurn = await acceptedTurn(broken);
  const originalWorker = beforeCrash.spawned.at(-1);
  const originalPid = originalWorker.pid;
  await writeFile(join(isolated.home, `worker-${originalPid}.crash`), "", {
    flag: "wx",
    mode: 0o600,
  });
  await win.waitForFunction(
    (id) => window.__agentProbe.lifecycle.some((event) =>
      event.type === "exited" && event.sessionIds?.includes(id)),
    broken,
    { timeout: 25000 },
  );
  assert.equal(
    await win.evaluate(({ id, runId }) => window.__agentProbe.events.some(({ env }) =>
      env.sessionId === id && env.event.runId === runId && !env.event.agentId &&
      env.event.type === "turn_complete" && env.event.reason === "completed"),
      { id: broken, runId: brokenTurn }),
    false,
    "An accepted turn must not report successful completion on Worker death",
  );
  finishCrashedResponse.resolve();
  assert.equal(
    (await fixture.assertWorker(app, { requireWorker: false })).mainPid,
    beforeCrash.mainPid,
  );

  providerPhase = "worker-recovered";
  await win.evaluate(() => {
    delete window.__agentProbe.result;
    delete window.__agentProbe.error;
  });
  const repaired = await createWorkbenchDraft(win);
  await run("Verify the replacement worker.", repaired, cwd);
  let replacement;
  await waitFor(
    async () => {
      replacement = await fixture.assertWorker(app);
      return replacement.spawned.some(
        (row) => !beforeCrash.spawned.some((prior) => prior.pid === row.pid),
      );
    },
    "Host did not start a replacement worker",
    25000,
  );
  const replacementWorker = replacement.spawned.find(
    (row) => !beforeCrash.spawned.some((prior) => prior.pid === row.pid),
  );
  assert.equal(
    replacementWorker.ppid,
    originalWorker.ppid,
    "The replacement must start in the same Host process",
  );
  await win.waitForFunction(
    (id) =>
      window.__agentProbe.events.some(
        ({ env }) => env.sessionId === id && env.event.type === "turn_complete",
      ),
    repaired,
  );
  const recovery = await win.evaluate(
    (id) =>
      window.__agentProbe.events
        .filter(({ env }) => env.sessionId === id)
        .map(({ env }) => env.event),
    repaired,
  );
  assert.equal(recovery.filter((event) => event.type === "turn_complete").length, 1);
  assert(
    recovery
      .filter((event) => event.type === "text_delta")
      .map((event) => event.text)
      .join("")
      .includes("Replacement worker completed."),
  );
  console.log(
    "PASS: killing the fixture's live agent worker interrupts its turn; the same workbench completes one turn through its replacement",
  );
} catch (error) {
  console.error(processLog.join("").slice(-7000));
  console.error(
    "Provider requests",
    model?.requests.map(({ scenario, body }) => ({
      scenario,
      tools: body.tools?.length,
      role: body.messages?.at(-1)?.role,
      latestTool: body.messages?.findLast((row) => row.role === "tool")?.tool_call_id,
    })),
  );
  console.error(
    "Workbench",
    await win
      ?.evaluate(() => ({
        lifecycle: window.__agentProbe.lifecycle,
        result: window.__agentProbe.result,
        error: window.__agentProbe.error,
        events: window.__agentProbe.events
          .slice(-10)
          .map(({ env }) => ({ id: env.sessionId, type: env.event.type })),
        body: document.body.innerText.slice(-800),
      }))
      .catch(() => undefined),
  );
  throw error;
} finally {
  finishCrashedResponse.resolve();
  releaseProvider.resolve();
  releaseSuffix.resolve();
  try {
    await app?.close();
  } finally {
    await model?.close();
    await isolated.cleanup();
  }
}
