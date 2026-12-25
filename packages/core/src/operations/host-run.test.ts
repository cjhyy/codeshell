import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaintextCipher } from "../credentials/cipher.js";
import { GITHUB_OPERATION_CONFLICT_SCOPE } from "../links/operation-recovery.js";
import { ScopedRunLedger } from "./host-run.js";
import { isOperationLedgerRequest } from "./host-transport.js";
import type { OperationPlan } from "./ledger.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(sessionId: string, state?: object) {
  const root = mkdtempSync(join(tmpdir(), "host-run-"));
  roots.push(root);
  const write = (value: object) => {
    mkdirSync(join(root, sessionId), { recursive: true });
    writeFileSync(join(root, sessionId, "state.json"), JSON.stringify(value));
  };
  if (state) write(state);
  const ledger = () =>
    new ScopedRunLedger(
      root,
      sessionId,
      "run-1",
      new PlaintextCipher(),
      undefined,
      GITHUB_OPERATION_CONFLICT_SCOPE,
      true,
    );
  const commits: string[] = [];
  const prepare = (current: ScopedRunLedger, intentId: string) => {
    const plan: OperationPlan = {
      sessionId,
      intentId,
      service: "github",
      action: "create_issue",
      channel: "local-link",
      account: { id: "account", connectionId: "connection" },
      target: { owner: "owner", repo: "repo" },
      parameters: { body: "body" },
      postcondition: { kind: "matches" },
    };
    const request = {
      sessionId,
      runId: "run-1",
      ephemeral: true as const,
      method: "prepare" as const,
    };
    return current.run({ ...request, args: [plan] }, () => commits.push(intentId));
  };
  return { write, ledger, prepare, commits };
}

test("a persisted Quick Chat keeps the in-memory ledger bound to its incarnation", () => {
  const sessionId = "qchat-ledger";
  const f = fixture(sessionId, { sessionId, ephemeral: true, startedAt: 1 });
  const ledger = f.ledger();
  expect(f.prepare(ledger, "first")).toMatchObject({ id: expect.any(String) });
  expect(f.commits).toEqual(["first"]);
  // A replaced Session at the same path is refused.
  f.write({ sessionId, ephemeral: true, startedAt: 2 });
  expect(() => f.prepare(ledger, "second")).toThrow("Operation Session is durable");
  expect(f.commits).toEqual(["first"]);
});

test("a durable Session cannot borrow the ephemeral ledger", () => {
  const sessionId = "qchat-durable";
  const f = fixture(sessionId, { sessionId, ephemeral: false, startedAt: 1 });
  expect(() => f.ledger()).toThrow("Operation Session is durable");
  const other = fixture("qchat-other", {
    sessionId: "someone-else",
    ephemeral: true,
    startedAt: 1,
  });
  expect(() => other.ledger()).toThrow("Operation Session is durable");
});

test("a process-local ephemeral run has no directory and still commits", () => {
  const f = fixture("panel-task-local");
  expect(f.prepare(f.ledger(), "only")).toMatchObject({ id: expect.any(String) });
  expect(f.commits).toEqual(["only"]);
  // A directory appearing later is a different, durable identity.
  const ledger = f.ledger();
  f.write({ sessionId: "panel-task-local", ephemeral: false, startedAt: 1 });
  expect(() => f.prepare(ledger, "later")).toThrow("Operation Session is durable");
});

test("a request may name another Session as its parent and nothing else", () => {
  const request = { sessionId: "child", runId: "run-1", method: "prepare", args: [] };
  expect(isOperationLedgerRequest(request)).toBe(true);
  expect(isOperationLedgerRequest({ ...request, parentSessionId: "parent" })).toBe(true);
  for (const parentSessionId of ["child", "", "..", "a/b", 1, null])
    expect(isOperationLedgerRequest({ ...request, parentSessionId })).toBe(false);
});
