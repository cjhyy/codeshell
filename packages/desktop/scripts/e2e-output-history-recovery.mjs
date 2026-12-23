import { guardedWorkerTree } from "./guarded-worker-tree.mjs";
/* Real Main composition → preload → Native App → explicit review → durable checkpoint.
 * Synthetic records, private HOME, deny-all model network; no current user App is touched. */
/* global window, localStorage */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createBunTestEnvironment } from "../../../scripts/bun-test-completion.mjs";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = await mkdtemp(join(tmpdir(), "codeshell-output-recovery-ui-"));
const keyringKeys = [
  "DBUS_SESSION_BUS_ADDRESS",
  "DBUS_SESSION_BUS_PID",
  "GNOME_KEYRING_CONTROL",
  "GNOME_KEYRING_PID",
  "SECURITYSESSIONID",
  "XDG_CURRENT_DESKTOP",
  "WAYLAND_DISPLAY",
];
const keyring = Object.fromEntries(
  keyringKeys.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
);
const env = { ...createBunTestEnvironment(process.env, root), ...keyring };
for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
Object.assign(process.env, env);
const isolated = {
  home: env.HOME,
  codeShellHome: env.CODE_SHELL_HOME,
  userDataDir: join(env.HOME, "electron-user-data"),
};
const {
  launchCodeShellElectron,
  seedViewOnlyWorkbench,
  findCodeShellWindow,
  captureRendererErrors,
  verifyElectronMainIdentity,
} = await import("./electron-harness.mjs");
const { prepareConfinedElectronFixture } = await import("./confined-electron-fixture.mjs");
const origin = "http://127.0.0.1:9";
const fixture = await prepareConfinedElectronFixture({
  appDir,
  isolated,
  origin,
  guardModule: new URL("./output-history-recovery-guard.mjs", import.meta.url).href,
});
fixture.env.CODESHELL_COST_GUI_GUARD_LOG = join(isolated.home, "cost-gui-guard.jsonl");
const evidence = join(root, "evidence");
await mkdir(evidence, { mode: 0o700 });
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const rows = async (file) =>
  (await readFile(file, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
let app,
  win,
  phase = "seed",
  passed = false,
  errorMessage;
let mainPid,
  mainIdentity,
  mainExit,
  workerPids = [];
const observations = [];
const answerViews = [];
const step = async (name, body) => {
  phase = name;
  console.log(`RECOVERY: ${name}`);
  await body();
  observations.push(name);
};
// An earlier process already confirmed and published the checkpoint, then
// ended with only its registration change prepared. A fresh App must show it.
const confirmedBeforeLaunch = process.argv.includes("--confirmed-before-launch");
const reviewStep = (name, body) => (confirmedBeforeLaunch ? undefined : step(name, body));
const coldStep = (name, body) => (confirmedBeforeLaunch ? step(name, body) : undefined);
async function verifyProcesses() {
  mainIdentity = await verifyElectronMainIdentity(app, {
    executable: createRequire(import.meta.url)("electron"),
    home: isolated.home,
  });
  const receipts = await rows(fixture.env.CODESHELL_COST_GUI_GUARD_LOG);
  const tree = await guardedWorkerTree(isolated.home, mainPid, receipts);
  const spawned = await rows(join(isolated.home, "spawned-workers.jsonl"));
  for (const receipt of receipts) {
    assert.equal(receipt.kind, "cost-gui-deny-all");
    assert.equal(receipt.homeId, hash(isolated.home));
    assert.equal(receipt.origin, origin);
    assert.equal(receipt.negativeProbes, 7);
  }
  assert.ok(receipts.some((item) => item.pid === mainPid));
  for (const worker of spawned) {
    assert.ok(tree.hasWorker(worker));
    await writeFile(join(isolated.home, `worker-${worker.pid}.permit`), "verified", {
      mode: 0o600,
    });
  }
  workerPids = spawned.map((item) => item.pid);
  return receipts;
}
async function seedRecords(...args) {
  const seeded = spawn(
    process.execPath,
    [
      "--import",
      new URL("./output-history-recovery-guard.mjs", import.meta.url).href,
      fileURLToPath(new URL("./output-history-recovery-seed.mjs", import.meta.url)),
      ...args,
    ],
    {
      env: {
        ...env,
        ...Object.fromEntries(
          Object.entries(fixture.env).filter(([, value]) => value !== undefined),
        ),
      },
      stdio: "inherit",
      timeout: 30_000,
    },
  );
  const seedExit = await new Promise((done, reject) => {
    seeded.once("error", reject);
    seeded.once("exit", (code, signal) => done({ code, signal }));
  });
  assert.deepEqual(seedExit, { code: 0, signal: null });
}
async function verifyRecoveredAnswer(seed) {
  const expected =
    Array.from({ length: 1200 }, (_, i) => `OWNED ANSWER ${i} ` + "synthetic ".repeat(100)).join(
      "\n",
    ) + "\n";
  assert.equal(expected.length, seed.answer.chars);
  assert.equal(
    hash(expected),
    seed.answer.sha256,
    "the expected answer matches the original fixture",
  );

  // The v3 reader pages byte ranges. Each range is also paged into
  // bounded Markdown source views. Exercise both sets of controls.
  const item = win.locator('[data-session-feed] [data-item-type="agentMessage"]').first();
  const range = item.locator('[data-range="text"]');
  const pager = item.locator("[data-paged-text]").first();
  const pages = [];
  let offset = 0;
  while (offset < expected.length) {
    const position = expected.slice(offset, offset + 1200);
    await range.click();
    // The first projection can have the same prefix as the full range.
    await item.locator('[aria-busy="false"]').first().waitFor();
    await pager.locator("pre").filter({ hasText: position }).waitFor();
    const previous = pager.getByRole("button", { name: "Previous page", exact: true });
    const next = pager.getByRole("button", { name: "Next page", exact: true });
    await pager.getByRole("status").filter({ hasText: "Page 1" }).waitFor();
    assert.equal(await previous.isDisabled(), true);
    let index = 1;
    for (;;) {
      const text = await pager.locator("pre").textContent();
      assert.ok(text && text.length <= 32 * 1024, "each visible page has bounded complete text");
      assert.equal(hash(text), hash(expected.slice(offset, offset + text.length)));
      pages.push(text);
      offset += text.length;
      if (await next.isDisabled()) break;
      assert.ok(pages.length < 64, "pagination reaches the end of the owned answer");
      await next.click();
      await pager
        .getByRole("status")
        .filter({ hasText: "Page " + ++index })
        .waitFor();
    }
  }
  assert.equal(await range.count(), 0);
  assert.ok(pages.length > 1, "the fixture exercises real large-message pagination");
  assert.equal(pages.join(""), expected, "all UI pages retain the complete IPC answer in order");
  await pager.getByText(/OWNED ANSWER 1199/).waitFor();
  answerViews.push({ pages: pages.length, chars: expected.length, sha256: hash(expected) });
}
try {
  await seedRecords(...(confirmedBeforeLaunch ? ["--confirmed-before-launch"] : []));
  // A late no-project prompt must not cover the recovery review after hydration.
  await seedViewOnlyWorkbench(isolated);
  const seed = await json(join(isolated.home, "recovery-seed.json"));
  const cachePath = join(isolated.codeShellHome, "desktop", "transcript-cache", seed.cacheName);
  const cacheHash = hash(await readFile(cachePath));
  const cached = (await json(cachePath)).state.messages[0];
  assert.equal(cached.text, "OWNED UNCERTAIN INPUT DO NOT AUTO SEND");
  assert.equal(cached.attachments[0].path, "held-attachment.txt");
  await step("launch real guarded Main/preload/renderer", async () => {
    app = await launchCodeShellElectron({
      appDir,
      ...isolated,
      mainEntry: fixture.mainEntry,
      env: fixture.env,
      runtimeTimeoutMs: 120_000,
      ...(confirmedBeforeLaunch && {
        mainBootstrap: fileURLToPath(
          new URL("./output-history-recovery-observer.cjs", import.meta.url),
        ),
      }),
    });
    mainPid = app.process().pid;
    win = await findCodeShellWindow(app);
    win.setDefaultTimeout(20_000);
    await win.setViewportSize({ width: 1360, height: 1000 });
    await verifyProcesses();
    const viewOnly = win.getByRole("button", { name: /^(仅查看|View only)/ });
    if (
      await viewOnly.waitFor({ state: "visible", timeout: 5_000 }).then(
        () => true,
        () => false,
      )
    )
      await viewOnly.click();
    await win.evaluate(() => {
      localStorage.setItem("codeshell.uiLanguage", "en");
      window.dispatchEvent(new window.Event("codeshell:language-changed"));
    });
    if (confirmedBeforeLaunch) {
      // A prepared rebind is deliberately hidden from ordinary directory
      // reads. Finish the already accepted recovery through the guarded
      // status request before a fresh workbench enumerates the session.
      const status = await win.evaluate(
        (id) => window.codeshell.getSessionOutputRecoveryStatus(id),
        seed.id,
      );
      assert.equal(status.incomplete, false);
      await win.reload();
    }
    // Directory registration does not select a session in a fresh window.
    await win.getByText("Owned history recovery", { exact: true }).first().click();
  });
  const rendererErrors = captureRendererErrors(win);
  const recovery = win.locator("[data-native-output-recovery]");
  await reviewStep(
    "incomplete history keeps the draft and exposes an actual recovery review",
    async () => {
      await recovery.getByRole("button", { name: "Review recovery", exact: true }).waitFor();
      await recovery.getByRole("button", { name: "Review recovery", exact: true }).click();
      await recovery
        .getByText(
          "Verified and retained 1 conversation turns, 1 inputs, 0 tool calls and 0 tool results.",
          { exact: true },
        )
        .waitFor();
      assert.equal(
        hash(await readFile(join(seed.directory, "state.json"))),
        seed.hashes["state.json"],
      );
      await recovery.getByRole("button", { name: "Cancel", exact: true }).click();
      assert.equal(
        hash(await readFile(join(seed.directory, "state.json"))),
        seed.hashes["state.json"],
      );
      const composer = win.locator("textarea:visible").first();
      await composer.fill("OWNED DRAFT PRESERVED WITHOUT SEND");
      await recovery.getByRole("button", { name: "Review recovery", exact: true }).click();
      await recovery
        .getByRole("button", { name: "Preserve records and recover", exact: true })
        .waitFor();
      await win.screenshot({ path: join(evidence, "review.png"), animations: "disabled" });
    },
  );
  await reviewStep(
    "explicit confirmation checkpoints the same session and fully reloads all journal pages",
    async () => {
      await recovery
        .getByRole("button", { name: "Preserve records and recover", exact: true })
        .click();
      await recovery
        .getByText("This conversation has a known history gap", { exact: true })
        .waitFor();
      await verifyRecoveredAnswer(seed);
      // Only inputs held in this window are eligible for review. An abandoned
      // renderer cache cannot supply a resendable input or an attachment.
      assert.equal(
        await win.getByText("OWNED UNCERTAIN INPUT DO NOT AUTO SEND", { exact: true }).count(),
        0,
      );
      assert.equal(
        await win.locator("textarea:visible").first().inputValue(),
        "OWNED DRAFT PRESERVED WITHOUT SEND",
      );
      assert.equal(
        await recovery.getByRole("button", { name: "Review recovery", exact: true }).count(),
        0,
      );
      assert.equal(
        await recovery
          .getByRole("button", { name: "History checked — resend held inputs", exact: true })
          .count(),
        0,
      );
      assert.equal(await recovery.getByText("held-attachment.txt").count(), 0);
      assert.equal(hash(await readFile(cachePath)), cacheHash);
      const state = await json(join(seed.directory, "state.json"));
      assert.equal(state.sessionId, seed.id);
      assert.equal(state.outputCoverage.unpaired, false);
      assert.equal(state.outputHistoryRecovery.historicalGap, true);
      for (const name of ["transcript.jsonl", "output-journal.jsonl", "external-runtime.json"])
        assert.equal(hash(await readFile(join(seed.directory, name))), seed.hashes[name]);
      const archive = join(
        seed.directory,
        ".output-history-recovery",
        state.outputHistoryRecovery.recoveryId,
      );
      const names = await readdir(archive);
      assert.ok(names.includes("receipt.json"));
      const receipt = await json(join(archive, "receipt.json"));
      assert.equal(receipt.historicalGap, true);
      assert.equal(receipt.sessionId, seed.id);
      assert.ok(receipt.source.every((item) => item.sha256 !== cacheHash));
      for (const [name, expected] of Object.entries(seed.hashes))
        assert.ok(
          receipt.source.some(
            (item) =>
              item.name === (name === "output-journal.jsonl" ? "journal.jsonl" : name) &&
              item.sha256 === expected,
          ),
          `receipt preserves ${name}`,
        );
      for (const source of receipt.source)
        assert.equal(
          hash(await readFile(join(archive, source.name))),
          source.sha256,
          "backup bytes match the accepted receipt",
        );
      // Recovery also promises a valid legacy checkpoint. Audit it
      // independently after comparing the actual v3 UI to every source byte.
      // The Desktop reads it through the Host v3 reader; audit the journal directly.
      const sessions = dirname(seed.directory);
      const recoveredPages = (() => {
        let after, through;
        for (let pages = 1; pages <= 64; pages++) {
          const page = readOutputJournal(sessions, seed.id, { after, through });
          if (
            page.status !== "ok" ||
            !page.historicalGap ||
            page.next === after ||
            (through && through !== page.through)
          )
            throw Error("Invalid recovery page");
          if (page.complete) return pages;
          after = page.next;
          through = page.through;
        }
        throw Error("Unbounded recovery checkpoint");
      })();
      assert.ok(recoveredPages >= 2, "fresh checkpoint must complete multiple real journal pages");
      const oldRead = readOutputJournal(sessions, seed.id, { after: seed.oldCursor });
      assert.equal(oldRead.status, "cursor_invalid");
      const fresh = await win.evaluate((id) => window.codeshell.subscribeSession(id, 0), seed.id);
      assert.equal(fresh.historicalGap, true);
      assert.notEqual(fresh.outputUnpaired, true);
      await writeFile(
        join(evidence, "checkpoint.json"),
        JSON.stringify(
          {
            sessionId: state.sessionId,
            historicalGap: true,
            oldCursorRejected: true,
            recoveredPages,
            receiptSourceNames: receipt.source.map((item) => item.name),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      await win.screenshot({ path: join(evidence, "recovered.png"), animations: "disabled" });
    },
  );
  await reviewStep(
    "new production-writer output and renderer reload retain the gap without replaying old work",
    async () => {
      await seedRecords("--append-after-checkpoint");
      await win.reload();
      await recovery
        .getByText("This conversation has a known history gap", { exact: true })
        .waitFor();
      await verifyRecoveredAnswer(seed);
      await win.getByText("OWNED NEW OUTPUT AFTER CHECKPOINT", { exact: true }).waitFor();
      await recovery.getByRole("button", { name: "Dismiss for this conversation" }).click();
      const gapNotice = recovery.getByText("This conversation has a known history gap", {
        exact: true,
      });
      await gapNotice.waitFor({ state: "hidden" });
      await win.reload();
      await win.getByText("OWNED NEW OUTPUT AFTER CHECKPOINT", { exact: true }).waitFor();
      assert.equal(await gapNotice.count(), 0);
      const dismissedState = await json(join(seed.directory, "state.json"));
      assert.equal(dismissedState.outputHistoryRecovery.historicalGap, true);
      assert.equal(
        hash(await readFile(join(seed.directory, "external-runtime.json"))),
        seed.hashes["external-runtime.json"],
      );
      await verifyProcesses();
      assert.deepEqual(rendererErrors, []);
      assert.deepEqual(
        (await rows(join(isolated.home, "recovery-operations.jsonl"))).filter(
          (item) => item.kind === "forbidden",
        ),
        [],
      );
      assert.equal(await readFile(seed.attachment, "utf8"), "OWNED ATTACHMENT PRESERVED");
    },
  );
  await coldStep(
    "a fresh App shows the already confirmed checkpoint on first open without another acceptance",
    async () => {
      const prepared = await json(join(isolated.home, "prepared.json"));
      assert.notEqual(prepared.pid, mainPid);
      assert.notEqual(prepared.before, prepared.after);
      // Read on the first open: no reload, review, confirmation or input.
      await verifyRecoveredAnswer(seed);
      await recovery
        .getByText("This conversation has a known history gap", { exact: true })
        .waitFor();
      const order = await app.evaluate(() => globalThis.outputRecoveryOrder);
      const opens = order.filter((event) => event.startsWith("reply session-v2/sessions/open"));
      assert.ok(opens.length >= 1);
      assert.deepEqual(
        opens.filter((event) => event !== "reply session-v2/sessions/open ok"),
        [],
        "the replaced registration is never opened",
      );
      const firstOpen = order.indexOf("request session-v2/sessions/open");
      assert.ok(order.indexOf("history reset") >= 0 && order.indexOf("history reset") < firstOpen);
      assert.ok(order.indexOf("end status") >= 0 && order.indexOf("end status") < firstOpen);
      assert.equal(order.includes("begin plan"), false);
      assert.equal(order.includes("request agent/run"), false);
      assert.equal(order.includes("request session-v2/sessions/submitInput"), false);
      await win.screenshot({ path: join(evidence, "cold-open.png"), animations: "disabled" });
      await win.reload();
      await verifyRecoveredAnswer(seed);
      assert.equal(answerViews.length, 2);
      assert.deepEqual(answerViews[0], answerViews[1]);
      await verifyProcesses();
      assert.deepEqual(rendererErrors, []);
      const operations = await rows(join(isolated.home, "recovery-operations.jsonl"));
      assert.deepEqual(
        operations.filter(
          (item) => item.operation === "sessions:outputRecoveryApply" || item.kind === "forbidden",
        ),
        [],
      );
      // The same single checkpoint, accepted once in the earlier process.
      const state = await json(join(seed.directory, "state.json"));
      assert.equal(state.outputHistoryRecovery.planId, prepared.planId);
      assert.equal(state.outputHistoryRecovery.recoveryId, prepared.recoveryId);
      assert.equal(state.outputJournalBinding.coverageIdentity, prepared.after);
      assert.equal(state.outputCoverage.unpaired, false);
      assert.deepEqual(await readdir(join(seed.directory, ".output-history-recovery")), [
        prepared.recoveryId,
      ]);
      await writeFile(join(evidence, "cold-order.json"), JSON.stringify(order, null, 2), {
        mode: 0o600,
      });
    },
  );
  passed = true;
} catch (error) {
  errorMessage = String(error?.stack ?? error);
  if (win) {
    await win.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
    await writeFile(
      join(evidence, "failure-dom.txt"),
      await win
        .locator("body")
        .innerText()
        .catch(() => "unavailable"),
      { mode: 0o600 },
    );
  }
  console.error(`RECOVERY FAILED (${phase}): ${errorMessage}`);
} finally {
  if (app) {
    const child = app.process();
    try {
      await app.close();
    } catch (error) {
      passed = false;
      errorMessage ??= String(error);
    }
    mainExit = { code: child.exitCode, signal: child.signalCode };
    if (child.exitCode !== 0 || child.signalCode !== null) passed = false;
  }
  const aliveWorkers = workerPids.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code !== "ESRCH";
    }
  });
  if (aliveWorkers.length) passed = false;
  const operations = await rows(join(isolated.home, "recovery-operations.jsonl"));
  if (operations.some((item) => item.kind === "forbidden")) passed = false;
  const receipt = {
    status: passed ? "passed" : "failed",
    phase,
    error: errorMessage,
    evidence,
    observations,
    answerViews,
    mainPid,
    mainIdentity,
    mainExit,
    workerPids,
    aliveWorkers,
    forbiddenOperations: operations.filter((item) => item.kind === "forbidden"),
    ipc: operations.filter((item) => item.kind === "ipc"),
    guardReceipts: await rows(fixture.env.CODESHELL_COST_GUI_GUARD_LOG),
    scope:
      "Actual source Main/preload/Native App; synthetic persisted history; no provider calls or user App operations",
  };
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(receipt, null, 2), {
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      status: receipt.status,
      evidence,
      mainExit,
      aliveWorkers,
      forbiddenOperations: receipt.forbiddenOperations.length,
    }),
  );
  process.exitCode = passed ? 0 : 1;
}
