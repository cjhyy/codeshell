/* global window, document */
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Desktop Host readiness precedes the document's session handshake. Wait
// for issuance, never retry the run itself or supply a replacement id.
export async function createWorkbenchDraft(page, projectId = null) {
  const draft = await page.waitForFunction((project) => {
    try {
      return window.codeshell.sessionV3.createDraftId(project);
    } catch {
      return false;
    }
  }, projectId);
  return draft.jsonValue();
}

// A standalone reader (v3 conformance, or the Chromium relay) needs
// its own document. Keep the production sandbox preload, frame and Host
// checks. Do not boot a second reader alongside the workbench on its port.
export async function loadReaderDocument(page) {
  const entry = await page.evaluate(() => document.querySelector('script[type="module"]').src);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: [entry] });
    await page.reload();
    assert.equal(await page.locator("#root > *").count(), 0);
    await page.waitForFunction(() => !!window.codeshell?.sessionV3);
  } finally {
    await cdp.detach();
  }
}

export async function startSessionReader(page) {
  await loadReaderDocument(page);
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        window.sessionNotices = [];
        window.codeshell.sessionV3.listen((event) => {
          if (event.type === "notice") window.sessionNotices.push(event.notice);
          if (event.type !== "ready") return;
          window.readSession = async (method, params) => {
            const reply = await event.request(method, params);
            if (!reply.ok)
              throw Object.assign(new Error(String(reply.code)), { delivery: reply.delivery });
            return reply.result;
          };
          window
            .readSession("initialize", {
              sessionVersions: [3],
              inputReceipts: true,
              ordinaryInput: true,
            })
            .then(resolve, reject);
        });
      }),
  );
}

// A projection commit can hold the database even during prepare or ATTACH.
// Only repeat the read, with a fresh connection and no transaction across waits.
export async function readFixtureSnapshot(file, read) {
  const { DatabaseSync } = await import("node:sqlite");
  for (let attempt = 0; ; attempt++) {
    try {
      const db = new DatabaseSync(file, { readOnly: true, timeout: 100 });
      try {
        return read(db);
      } finally {
        db.close();
      }
    } catch (error) {
      if (error.code !== "ERR_SQLITE_ERROR" || error.errcode !== 5 || attempt >= 3) throw error;
      await delay(25);
    }
  }
}

// The mock provider answers the independent first-turn title request too.
// A completed turn alone does not mean this last directory write has arrived.
export async function waitForWorkbenchTitle(home, sessionId, expected) {
  const file = join(home, "session-v2", "directory.sqlite");
  const deadline = Date.now() + 10_000;
  let facts;
  do {
    const row = await readFixtureSnapshot(file, (db) =>
      db.prepare("SELECT facts FROM directory_state WHERE sessionId = ?").get(sessionId),
    );
    facts = row && JSON.parse(row.facts);
    if (facts?.title === expected && !facts.running && facts.status === "completed") return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(JSON.stringify({ sessionId, expected, facts }));
}

// Acceptance and terminal delivery are independent. Observe the durable turn
// named by this receipt, even if it finished before the renderer got the reply.
export async function completedWorkbenchTurn(home, receipt, sessionId, inputId) {
  assert.equal(receipt?.status, "accepted", JSON.stringify(receipt));
  assert.equal(receipt.sessionId, sessionId);
  assert.equal(receipt.inputId, inputId);
  assert.ok(receipt.turnId);
  const { DatabaseSync } = await import("node:sqlite");
  const file = join(home, "session-v2", "history-2.sqlite");
  const deadline = Date.now() + 10_000;
  let turn;
  do {
    // A concurrent projection commit can briefly own the writer lock. Retry
    // the observation alone and never keep a read transaction across waits.
    const db = new DatabaseSync(file, { readOnly: true, timeout: 100 });
    try {
      turn = db.prepare("SELECT status, reason, error FROM turns WHERE sessionId = ? AND turnId = ?")
        .get(sessionId, receipt.turnId);
      if (turn && turn.status !== "inProgress") {
        assert.equal(turn.status, "completed", JSON.stringify(turn));
        return turn;
      }
    } catch (error) {
      if (error.code !== "ERR_SQLITE_ERROR" || error.errcode !== 5) throw error;
    } finally {
      db.close();
    }
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(JSON.stringify({ sessionId, inputId, turnId: receipt.turnId, turn }));
}

export async function runWorkbenchTurn(page, home, task, options) {
  const result = await page.evaluate(
    ({ task, options }) => window.codeshell.run(task, options),
    { task, options },
  );
  assert.equal(result?.accepted, true, JSON.stringify(result));
  assert.equal(result.turnId, result.receipt.turnId);
  return completedWorkbenchTurn(home, result.receipt, options.sessionId, options.clientMessageId);
}
