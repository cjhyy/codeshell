/** Production Web entry → actual standalone Host/Worker → owned streaming model. */
/* global window */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import http, { request as namedRequest } from "node:http";
import https from "node:https";
import { createWebHostOperationsFixture, waitFor } from "./fixtures/web-host-operations.mjs";
import { installLocalNetworkGuard } from "./runtime-cost-smoke-isolation.mjs";
import { finishWebHostOperations } from "./fixtures/web-host-process-custody.mjs";

const submitInput = "session-v2/sessions/submitInput";
const lateTitle = process.argv.includes("--late-title");
assert(
  process.argv.slice(2).every((arg) => arg === "--late-title"),
  "Only --late-title is supported",
);
const fixture = await createWebHostOperationsFixture({ lateTitle });
const errors = [],
  blocked = [],
  wire = [],
  received = [],
  sockets = [],
  operations = [];
let driverGuard;
let browser,
  page,
  stage = "launch browser",
  passed = false,
  failure;
try {
  const { chromium } = createRequire(join(fixture.repository, "packages/desktop/package.json"))(
    "playwright",
  );
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CODESHELL_TEST_CHROMIUM ||
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : undefined),
  });
  // No Core runs in this driver. Its HTTP helpers may reach only the owned Host;
  // Host and Worker were guarded before import and can reach only the provider.
  installLocalNetworkGuard(fixture.url);
  let negativeProbes = 0;
  for (const probe of [
    () => fetch("https://example.invalid/denied"),
    () => fetch(fixture.providerOrigin + "/denied"),
    () => http.request("http://localhost:9/denied"),
    () => namedRequest("https://example.invalid/denied"),
    () => http.get(fixture.providerOrigin + "/denied"),
    () => https.request("https://example.invalid/denied"),
    () => https.get("https://example.invalid/denied"),
  ]) {
    assert.throws(probe, /refused a non-fixture request/);
    negativeProbes++;
  }
  driverGuard = { pid: process.pid, ppid: process.ppid, origin: fixture.url, negativeProbes };
  const workbenchChunk = /\/assets\/App-[^/]+\.js$/;
  const terminalChunk = /\/assets\/RemoteTerminal-[^/]+\.js$/;
  const requestedModules = [];
  let interruptWorkbench = !lateTitle;
  let missingChunkRequests = 0;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 820 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === fixture.url) {
      if (url.pathname.endsWith(".js")) requestedModules.push(url.pathname);
      if (interruptWorkbench && workbenchChunk.test(url.pathname)) {
        missingChunkRequests++;
        return route.fulfill({ status: 404, body: "Previous build asset expired" });
      }
      return route.continue();
    }
    blocked.push(url.origin + url.pathname);
    return route.abort();
  });
  await context.routeWebSocket("**/*", (route) => {
    const url = new URL(route.url());
    if (url.origin === fixture.url.replace("http:", "ws:") && url.pathname === "/ws")
      return route.connectToServer();
    blocked.push(url.origin + url.pathname);
    return route.close();
  });
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("websocket", (socket) => {
    sockets.push(socket.url());
    socket.on("framereceived", ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (
        ["session_title", "turn_complete"].includes(message.params?.event?.type) ||
        message.method === "serve/sessionsChanged"
      )
        received.push({ at: Date.now(), ...message });
    });
    socket.on("framesent", ({ payload }) => {
      const message = JSON.parse(String(payload));
      wire.push({
        method: message.method,
        sessionId: message.params?.sessionId,
        inputId: message.params?.inputId,
        task: message.method === submitInput ? message.params?.input?.task : undefined,
        queueAction:
          message.method === "session-v2/sessions/queue" ? message.params?.action?.kind : undefined,
      });
    });
  });
  stage = "actual administrator setup through production Web entry";
  await page.goto(fixture.url + "/#setup=" + fixture.token);
  await page.getByRole("heading", { name: "创建管理员账号", exact: true }).waitFor();
  const entryModules = await page
    .locator('script[type="module"][src]')
    .evaluateAll((scripts) => scripts.map((script) => new URL(script.src).pathname));
  assert(entryModules.length > 0);
  assert.deepEqual(requestedModules, entryModules, "Setup downloads only the entry module");
  await page.getByLabel("用户名", { exact: true }).fill("owned-admin");
  await page.getByLabel("密码", { exact: true }).fill("owned-web-host-password-12345");
  await page.getByRole("button", { name: "创建并进入", exact: true }).click();
  if (!lateTitle) {
    stage = "recover an expired workbench chunk after successful sign-in";
    await page.getByRole("alert").getByText("页面暂时无法载入。").waitFor();
    assert(missingChunkRequests > 0);
    interruptWorkbench = false;
    await page.getByRole("button", { name: "重新加载" }).click();
  }
  const composer = page.getByRole("textbox", { name: "任务内容", exact: true });
  await composer.waitFor();
  await page.locator(".connection-pill .dot.open").waitFor();
  assert.equal(
    requestedModules.filter((path) => workbenchChunk.test(path)).length,
    missingChunkRequests + 1,
  );
  assert(!requestedModules.some((path) => terminalChunk.test(path)), "Chat defers the terminal");
  operations.push({
    kind: "deferred-workbench",
    entryModules,
    requestedModules: [...requestedModules],
    recoveredAfterMissingChunk: !lateTitle,
  });
  const send = async (task, reply) => {
    await composer.fill(task);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.locator(".messages").getByText(reply, { exact: true }).waitFor();
    await page.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
    return new URL(page.url()).searchParams.get("session");
  };
  const select = async (sessionId) => {
    const summary = await page.evaluate(async (id) => {
      const response = await fetch("/api/v1/sessions");
      if (!response.ok) throw new Error("Actual session list read failed");
      return (await response.json()).sessions.find((s) => s.sessionId === id);
    }, sessionId);
    assert(summary, "Actual Host session must be persisted before selection");
    const title = summary.customTitle || summary.title;
    const button = page
      .locator(".sessions .session")
      .filter({ has: page.locator(".session-title").getByText(title, { exact: true }) });
    await button.click();
    await page.waitForFunction(
      (id) => new URL(window.location.href).searchParams.get("session") === id,
      sessionId,
    );
    await page.getByText("正在恢复会话记录…", { exact: true }).waitFor({ state: "hidden" });
  };
  const sessionA = await send("OWNED_INIT_A", "Saved OWNED_INIT_A.");
  assert(sessionA);
  await page.getByRole("button", { name: "新对话", exact: true }).click();
  const sessionB = await send("OWNED_INIT_B", "Saved OWNED_INIT_B.");
  assert(sessionB && sessionB !== sessionA);
  if (lateTitle) {
    stage = "inactive session title arrives after its completed turn";
    await fixture.waitLateTitle();
    await select(sessionA);
    await composer.fill("Owned A draft during B title");
    fixture.releaseLateTitle();
    await waitFor(
      () =>
        received.some(
          (message) =>
            message.params?.sessionId === sessionB &&
            message.params?.event?.type === "session_title" &&
            message.params.event.title === "Owned B late title",
        ),
      "actual late B title notification",
    );
    const readTitles = () =>
      page.evaluate(async () =>
        (await (await fetch("/api/v1/sessions")).json()).sessions.map(({ sessionId, title }) => ({
          sessionId,
          title,
        })),
      );
    const authoritative = await waitFor(async () => {
      const rows = await readTitles();
      return rows.some((row) => row.sessionId === sessionB && row.title === "Owned B late title")
        ? rows
        : null;
    }, "persisted late B title");
    const snapshot = {
      sessionA,
      sessionB,
      authoritative,
      sidebar: await page.locator(".sessions .session-title").allTextContents(),
      hostEvents: received,
      providerTimeline: fixture.titleTimeline,
    };
    await writeFile(
      join(fixture.evidence, "late-title-comparison.json"),
      JSON.stringify(snapshot, null, 2),
      { mode: 0o600 },
    );
    await waitFor(
      () =>
        page
          .locator(".sessions .session-title")
          .filter({ hasText: "Owned B late title" })
          .isVisible(),
      "inactive sidebar reflects authoritative late title",
      2000,
    );
    assert.equal(await composer.inputValue(), "Owned A draft during B title");
    assert.equal(new URL(page.url()).searchParams.get("session"), sessionA);
    assert.equal(
      await page.locator(".messages").getByText("Saved OWNED_INIT_A.", { exact: true }).count(),
      1,
    );
    assert.equal(
      await page.locator(".messages").getByText("Saved OWNED_INIT_B.", { exact: true }).count(),
      0,
    );
    snapshot.sidebarAfter = await page.locator(".sessions .session-title").allTextContents();
    snapshot.activeSessionAfter = new URL(page.url()).searchParams.get("session");
    snapshot.currentDraftAfter = await composer.inputValue();
    snapshot.passed = true;
    await writeFile(
      join(fixture.evidence, "late-title-comparison.json"),
      JSON.stringify(snapshot, null, 2),
      { mode: 0o600 },
    );
    await page.screenshot({
      path: join(fixture.evidence, "inactive-late-title.png"),
      animations: "disabled",
    });
    operations.push({
      operation: "actual-late-title-refreshes-inactive-sidebar-without-changing-current-draft",
      sessionA,
      sessionB,
      authoritativeTitle: "Owned B late title",
    });
  } else {
    await select(sessionA);

    stage = "actual upload 201 held → switch A to B → delayed response remains in A";
    console.log("WEB HOST stage: " + stage);
    const bytes = "Owned attachment bytes must remain in session A.\n";
    await composer.fill("OWNED_UPLOAD_A");
    await fixture.control("hold-next-upload");
    await page.locator('input[type="file"]').setInputFiles({
      name: "owned-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(bytes),
    });
    await fixture.waitUpload();
    await page.getByText("正在上传…", { exact: true }).waitFor();
    assert(await page.getByRole("button", { name: "发送", exact: true }).isDisabled());
    await select(sessionB);
    await composer.fill("Owned B draft must remain");
    await fixture.control("release-upload");
    await waitFor(
      () => page.getByRole("button", { name: "添加附件", exact: true }).isEnabled(),
      "upload settles in inactive session",
    );
    assert.equal(await page.locator(".attachments").count(), 0);
    assert.equal(await composer.inputValue(), "Owned B draft must remain");
    await select(sessionA);
    await page.getByRole("button", { name: "移除 owned-notes.txt", exact: true }).waitFor();
    assert.equal(await composer.inputValue(), "OWNED_UPLOAD_A");
    assert.equal(
      await page.getByRole("button", { name: "移除 owned-notes.txt", exact: true }).count(),
      1,
    );
    await page.screenshot({
      path: join(fixture.evidence, "upload-late-success-origin-session.png"),
      animations: "disabled",
    });
    await send("OWNED_UPLOAD_A", "Owned attachment accepted.");
    const uploaded = fixture.requests.find((r) => r.marker === "OWNED_UPLOAD_A");
    assert(uploaded);
    const modelInput = JSON.stringify(uploaded.body.messages);
    assert(
      modelInput.includes("owned-notes.txt") && modelInput.includes(".code-shell/attachments/"),
    );
    const filesA = await readdir(join(fixture.workspace, ".code-shell/attachments", sessionA));
    const attachment = filesA.find((file) => file.endsWith("-owned-notes.txt"));
    assert(attachment);
    assert.equal(
      await readFile(
        join(fixture.workspace, ".code-shell/attachments", sessionA, attachment),
        "utf8",
      ),
      bytes,
    );
    assert(
      !(await readdir(join(fixture.workspace, ".code-shell/attachments", sessionB)).catch((e) =>
        e.code === "ENOENT" ? null : Promise.reject(e),
      )),
    );
    await select(sessionB);
    assert.equal(await composer.inputValue(), "Owned B draft must remain");
    assert.equal(await page.locator(".attachments").count(), 0);
    operations.push({
      operation: "real-upload-late-success-stays-with-origin-session",
      sessionA,
      sessionB,
      bytes: Buffer.byteLength(bytes),
      stagedPath: relative(
        fixture.workspace,
        join(fixture.workspace, ".code-shell/attachments", sessionA, attachment),
      ),
    });
    await select(sessionA);

    stage = "actual Worker stream → owned WebSocket drop → missed journal replay → no repeated Run";
    console.log("WEB HOST stage: " + stage);
    const wireStart = wire.length;
    await composer.fill("OWNED_RECONNECT");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.locator(".message-streaming").filter({ hasText: "Owned stream first." }).waitFor();
    const before = sockets.length;
    const dropped = await fixture.control("drop-websockets");
    assert.equal(dropped.count, 1, "Drop only the one owned browser WebSocket");
    await page.locator(".connection-pill .dot.closed").waitFor();
    fixture.middle();
    await composer.fill("Owned reconnect draft remains");
    // An interrupted connection does not end the Host turn. Preserve both
    // the running indicator and the unsent draft, including keyboard submits.
    assert(await page.getByRole("button", { name: "停止", exact: true }).isDisabled());
    assert.equal(await page.locator(".composer .composer-submit:enabled").count(), 0);
    await composer.press("Enter");
    assert.equal(await composer.inputValue(), "Owned reconnect draft remains");
    await fixture.control("allow-reconnect");
    await page.locator(".connection-pill .dot.open").waitFor();
    await waitFor(() => sockets.length > before, "new actual browser WebSocket");
    await page
      .locator(".message-streaming")
      .filter({ hasText: "Owned stream first. Owned stream missed middle." })
      .waitFor();
    fixture.finish();
    const result = "Owned stream first. Owned stream missed middle. Owned stream final.";
    await page.locator(".messages").getByText(result, { exact: true }).waitFor();
    await page.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
    assert.equal(await composer.inputValue(), "Owned reconnect draft remains");
    const writes = wire
      .slice(wireStart)
      .filter(
        (r) => r.method === submitInput || r.method === "agent/run" || r.queueAction === "enqueue",
      );
    assert.equal(writes.length, 1, "Exactly one Host submission, no replay or queued draft");
    assert.equal(writes[0].method, submitInput);
    assert.equal(writes[0].sessionId, sessionA);
    assert.equal(writes[0].task, "OWNED_RECONNECT");
    assert(writes[0].inputId);
    assert.equal(fixture.requests.filter((r) => r.marker === "OWNED_RECONNECT").length, 1);
    assert.equal(
      await page.locator(".messages").getByText("OWNED_RECONNECT", { exact: true }).count(),
      1,
    );
    await page.screenshot({
      path: join(fixture.evidence, "real-worker-stream-reconnected.png"),
      animations: "disabled",
    });
    operations.push({
      operation: "real-worker-stream-reconnect-recovers-missed-text-without-repeat",
      sessionId: sessionA,
      browserSocketsBefore: before,
      browserSocketsAfter: sockets.length,
      modelRequests: 1,
      submitFrames: writes.length,
    });
  }
  const receipts = await fixture.receipts();
  const processes = receipts.filter((r) => r.kind === "pre-core-network-guard");
  assert(processes.some((r) => r.pid === fixture.hostPid && r.negativeProbes === 7));
  assert(
    processes.some(
      (r) =>
        r.ppid === fixture.hostPid && /agent-server-stdio/.test(r.entry) && r.negativeProbes === 7,
    ),
  );
  for (const r of processes) assert.equal(r.origin, fixture.providerOrigin);
  for (const op of operations)
    if (op.stagedPath) assert(!isAbsolute(op.stagedPath) && !op.stagedPath.startsWith(".."));
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(fixture.faults, []);
  passed = true;
} catch (error) {
  failure = String(error);
  if (page)
    await page
      .screenshot({ path: join(fixture.evidence, "failure.png"), animations: "disabled" })
      .catch(() => {});
  console.error(`Web Host operations failed at ${stage}; evidence: ${fixture.evidence}`);
  console.error(fixture.safeLogs().slice(-4000));
  throw error;
} finally {
  await finishWebHostOperations({
    closeBrowser: () => browser?.close(),
    closeFixture: () => fixture.close(),
    report: async (cleanupFailures) => {
      const cleanup = await readFile(join(fixture.evidence, "cleanup.json"), "utf8")
        .then(JSON.parse)
        .catch(() => null);
      const counts = Object.fromEntries(
        [
          "OWNED_INIT_A",
          "OWNED_INIT_B",
          "OWNED_UPLOAD_A",
          "OWNED_RECONNECT",
          "OWNED_TITLE_A",
          "OWNED_TITLE_B",
        ].map((marker) => [
          marker,
          fixture.requests.filter((request) => request.marker === marker).length,
        ]),
      );
      if (passed) {
        try {
          assert.equal(cleanup?.passed, true, "Owned Host/Worker/provider cleanup must complete");
          for (const [marker, count] of Object.entries(counts))
            assert.equal(
              count,
              lateTitle && ["OWNED_UPLOAD_A", "OWNED_RECONNECT"].includes(marker) ? 0 : 1,
              `Exact physical request count for ${marker}`,
            );
          assert.equal(fixture.requests.length, lateTitle ? 4 : 6);
          assert.deepEqual(fixture.faults, []);
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      passed = passed && cleanupFailures.length === 0;
      await writeFile(
        join(fixture.evidence, "report.json"),
        JSON.stringify(
          {
            sourceHead: fixture.sourceHead,
            artifactHashes: fixture.artifactHashes,
            driverGuard,
            passed,
            stage,
            failure,
            operations,
            wire,
            received,
            providerTimeline: fixture.titleTimeline,
            errors,
            blocked,
            providerFaults: fixture.faults,
            requestCountsAfterCleanup: counts,
            modelRequests: fixture.requests.map((request) => ({
              marker: request.marker,
              model: request.body.model,
              kind: request.body.stream === true ? "primary" : "session-title",
            })),
            receipts: await fixture.receipts().catch(() => []),
            cleanup,
            cleanupFailures: cleanupFailures.map(String),
            coverage:
              "Production compiled Web entry, native Chromium HTTP/WebSocket, unmodified Host request handlers, real stdio Engine Worker and staged attachment bytes. Provider is owned loopback SSE; fault controls cover a missing workbench asset, delayed upload response and owned WebSocket termination. Service workers are blocked and remain a separate untested boundary. No external account, paid model, or real user data.",
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    },
  });
}
console.log(
  `PASS Web real Host operations: ${operations.length} sequences; evidence: ${fixture.evidence}`,
);
