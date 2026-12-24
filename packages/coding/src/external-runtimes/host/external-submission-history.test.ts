import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { readExternalSubmissionHistory } from "./external-submission-history.js";

const row = (type: string, id: string, data: Record<string, unknown>) =>
  JSON.stringify({ type, id, data, turnNumber: 1, timestamp: 1 }) + "\n";
const user = (id: string, operation: string) =>
  row("message", id, { role: "user", clientMessageId: operation, content: id });
const result = (turnId: string, operationId: string, reason: string) =>
  row("external_run_result", reason, { version: 1, turnId, operationId, reason });

test("a reserved Goal is invisible until the matching later admission arrives", () => {
  const dir = mkdtempSync(join(tmpdir(), "pending-goal-"));
  const file = join(dir, "transcript.jsonl");
  try {
    const admit = (inputEventId: string) => row("run_input_admitted", "marker", { inputEventId });
    writeFileSync(file, admit("turn") + row("message", "turn", {
      role: "user", clientMessageId: "goal", sessionInputToken: "reservation", pendingRunInput: true,
    }) + admit("another"));
    const lookup = () => readExternalSubmissionHistory(file, "goal", "reservation").accepted;
    expect(lookup()).toBeUndefined();
    const commit = admit("turn");
    appendFileSync(file, commit.slice(0, -1));
    expect(lookup()).toBeUndefined();
    appendFileSync(file, "\n");
    expect(lookup()?.id).toBe("turn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("covers old acceptances and fresh IDs beyond 64 MiB with an incremental disk index", () => {
  const dir = mkdtempSync(join(tmpdir(), "external-submissions-"));
  const file = join(dir, "transcript.jsonl");
  try {
    writeFileSync(file, user("first", "old") + result("first", "old", "completed"));
    expect(readExternalSubmissionHistory(file, "fresh").complete).toBe(true);
    const padding = row("message", "pad", { role: "assistant", content: "账".repeat(340_000) });
    for (let page = 0; page < 67; page++) appendFileSync(file, padding);
    appendFileSync(file, user("duplicate", "old") + result("duplicate", "old", "model_error"));
    expect(statSync(file).size).toBeGreaterThan(64 * 1024 * 1024);
    expect(readExternalSubmissionHistory(file, "fresh")).toEqual({
      complete: true,
      accepted: undefined,
      receipt: undefined,
    });
    expect(readExternalSubmissionHistory(file, "old")).toMatchObject({
      complete: true,
      accepted: { id: "first" },
      receipt: { reason: "completed" },
    });
    appendFileSync(file, user("second", "fresh"));
    expect(readExternalSubmissionHistory(file, "fresh")).toMatchObject({
      complete: true,
      accepted: { id: "second" },
      receipt: undefined,
    });
    appendFileSync(file, result("second", "fresh", "completed"));
    expect(readExternalSubmissionHistory(file, "fresh").receipt?.reason).toBe("completed");

    rmSync(join(dir, ".external-submissions-v1.sqlite"));
    expect(readExternalSubmissionHistory(file, "old").accepted?.id).toBe("first");
    writeFileSync(file + ".next", user("replacement", "legacy"));
    renameSync(file + ".next", file);
    expect(readExternalSubmissionHistory(file, "old").accepted).toBeUndefined();
    expect(readExternalSubmissionHistory(file, "legacy").accepted?.id).toBe("replacement");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps a torn or malformed absence unverifiable and reads independently proven records", () => {
  const dir = mkdtempSync(join(tmpdir(), "external-submissions-"));
  const file = join(dir, "transcript.jsonl");
  try {
    const final = result("first", "old", "completed");
    writeFileSync(file, user("first", "old") + final.slice(0, -8));
    expect(readExternalSubmissionHistory(file, "fresh").complete).toBe(false);
    expect(readExternalSubmissionHistory(file, "old")).toMatchObject({
      accepted: { id: "first" },
      receipt: undefined,
      complete: false,
    });
    appendFileSync(file, final.slice(-8));
    expect(readExternalSubmissionHistory(file, "fresh").complete).toBe(true);
    expect(readExternalSubmissionHistory(file, "old").receipt?.reason).toBe("completed");
    appendFileSync(file, "{torn}\n" + user("second", "other"));
    expect(readExternalSubmissionHistory(file, "new")).toMatchObject({
      accepted: undefined,
      complete: false,
    });
    expect(readExternalSubmissionHistory(file, "other").accepted?.id).toBe("second");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("indexes orphaned terminal operation IDs across upgrade, rebuild, and appends", () => {
  const dir = mkdtempSync(join(tmpdir(), "orphaned-external-submissions-"));
  const file = join(dir, "transcript.jsonl");
  const index = join(dir, ".external-submissions-v1.sqlite");
  try {
    writeFileSync(file, result("legacy-turn", "legacy-op", "completed"));
    expect(readExternalSubmissionHistory(file, "absent").complete).toBe(true);
    // A previous version has the same transcript checkpoint and lacks the operation table.
    const db = sqliteDriver()!(index);
    try {
      db.exec("DROP TABLE operation_receipts; PRAGMA user_version = 0;");
    } finally {
      db.close();
    }
    const legacy = {
      complete: true,
      accepted: undefined,
      orphaned: {
        turnId: "legacy-turn",
        record: { turnId: "legacy-turn", reason: "completed", operationId: "legacy-op" },
      },
    };
    expect(readExternalSubmissionHistory(file, "legacy-op")).toMatchObject(legacy);
    expect(readExternalSubmissionHistory(file, "legacy-op")).toMatchObject(legacy);
    rmSync(index);
    expect(readExternalSubmissionHistory(file, "legacy-op")).toMatchObject(legacy);

    const next = result("next-turn", "next-op", "model_error");
    appendFileSync(file, next.slice(0, -1));
    expect(readExternalSubmissionHistory(file, "next-op")).toMatchObject({
      complete: false,
      accepted: undefined,
    });
    expect(readExternalSubmissionHistory(file, "legacy-op")).toMatchObject({
      ...legacy,
      complete: false,
    });
    appendFileSync(file, "\n");
    expect(readExternalSubmissionHistory(file, "next-op")).toMatchObject({
      complete: true,
      accepted: undefined,
      orphaned: { turnId: "next-turn", record: { reason: "model_error" } },
    });
    appendFileSync(file, result("another-turn", "next-op", "completed"));
    expect(readExternalSubmissionHistory(file, "next-op")).toMatchObject({
      complete: true,
      orphaned: { turnId: undefined, record: undefined },
    });
    expect(readExternalSubmissionHistory(file, "normal-new-id")).toEqual({
      complete: true,
      accepted: undefined,
      receipt: undefined,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
