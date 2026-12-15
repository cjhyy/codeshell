import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileMainModules } from "./main-worker-suite.mjs";

test("cold worker pages legacy event-only runs with identical timestamps and no request data", async () => {
  const compiled = await compileMainModules([
    "activity-history-worker-client",
    "activity-history-worker",
  ]);
  const sessionsDir = mkdtempSync(join(tmpdir(), "trace-only-"));
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const now = Date.now();
  const start = () => new compiled.module.ActivityHistoryWorker({ sessionsDir });
  let reader;
  try {
    // Old on-disk files have neither a request summary nor a runId.
    for (let i = 0; i < 27; i++) {
      const traceId = "legacy-" + i;
      const directory = join(sessionsDir, ".model-traces", "events", hash(traceId));
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, hash("span") + ".json"),
        JSON.stringify({
          traceId,
          id: "span",
          sessionId: i === 26 ? "other" : "mine",
          name: "execution",
          kind: "lifecycle",
          status: "cancelled",
          startedAt: now,
          endedAt: now + i,
          input: "private",
          error: "private",
        }),
      );
    }
    reader = start();
    const first = await reader.executionEvents({ sessionId: "mine", limit: 25 });
    assert.equal(first.items.length, 25);
    assert.ok(first.nextCursor);
    await reader.close();
    reader = start();
    const last = await reader.executionEvents({
      sessionId: "mine",
      limit: 25,
      cursor: first.nextCursor,
    });
    assert.equal(last.items.length, 1);
    assert.equal(last.nextCursor, undefined);
    const rows = first.items.concat(last.items);
    assert.equal(new Set(rows.map((row) => row.traceId)).size, 26);
    for (const row of rows) {
      assert.equal(row.sessionId, "mine");
      assert.equal(row.endedAt - row.startedAt, Number(row.traceId.slice(7)));
      assert.equal(row.status, "cancelled");
      for (const key of ["usage", "cost", "input", "error", "runId"]) assert.ok(!(key in row));
    }
    const { traceId } = last.items[0];
    assert.deepEqual(
      (await reader.executionEvents({ sessionId: "mine", traceId })).items,
      last.items,
    );
    assert.deepEqual((await reader.executionEvents({ sessionId: "other", traceId })).items, []);
    assert.equal((await reader.list()).total, 0);
    assert.equal((await reader.sessions()).total, 0);
  } finally {
    await reader?.close();
    compiled.remove();
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});
