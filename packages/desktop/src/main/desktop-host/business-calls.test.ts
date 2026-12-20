import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostBusinessCalls,
  claimBusinessCommit,
  type BusinessMethods,
} from "../../host/composition/business-calls.js";
import { storedMimiProactiveState } from "../../host/composition/mimi-proactive-state.js";
import type { NoticeLedgerCall } from "../../shared/mimi-notice-ledger.js";
import type { MimiProactiveChange } from "../../shared/mimi-proactive-state.js";

test("withdrawal fences a late commit but keeps acknowledged work", async () => {
  let committed = 0;
  const wait = Promise.withResolvers<void>();
  const calls = new HostBusinessCalls<Pick<BusinessMethods, "sessions/deleteFiles">>({
    "sessions/deleteFiles": async (_, grant) => {
      await wait.promise;
      claimBusinessCommit(grant.permit);
      committed++;
    },
  });
  const patch = { sessionId: "s" };
  const pending = calls.run("1", "sessions/deleteFiles", patch);
  calls.revoke("1");
  wait.resolve();
  await expect(pending).rejects.toThrow("revoked");
  expect(committed).toBe(0);
  await calls.run("2", "sessions/deleteFiles", patch);
  calls.revoke("2");
  expect(committed).toBe(1);
  await expect(calls.run("3", "__proto__", {})).rejects.toThrow("Unknown");
});

test("stuck ledger polls cannot consume the entire business queue and recover when drained", async () => {
  const gate = Promise.withResolvers<void>();
  const permits: Int32Array[] = [];
  const calls = new HostBusinessCalls<
    Pick<BusinessMethods, "mimi/noticeLedger" | "session/workbenchDirectory">
  >({
    "mimi/noticeLedger": async (_, { permit }) => {
      permits.push(permit);
      await gate.promise;
      return { ok: true, value: [] };
    },
    "session/workbenchDirectory": () => ({ rows: [] }),
  });
  const poll: NoticeLedgerCall = { method: "waiting", args: [] };
  const pending: Promise<unknown>[] = [];
  for (let i = 0; i < 512; i++) {
    const id = String(i);
    pending.push(calls.run(id, "mimi/noticeLedger", poll).catch((error) => error.message));
    calls.revoke(id, true);
    calls.revoke(id, true);
  }
  expect(permits).toHaveLength(8);
  expect(permits.every((permit) => Atomics.load(permit, 0) === -1)).toBe(true);
  expect(calls.health()).toEqual({ pending: 8, blocked: "mimi/noticeLedger", expired: 8 });
  expect(await calls.run("other", "session/workbenchDirectory", {})).toEqual({ rows: [] });
  gate.resolve();
  const results = await Promise.all(pending);
  expect(results[0]).toContain("no longer owns");
  expect(results.at(-1)).toContain("draining");
  expect(calls.health()).toEqual({ pending: 0 });
  expect(await calls.run("retry", "mimi/noticeLedger", poll)).toEqual({ ok: true, value: [] });
});

test("document cancellations are not timeouts and never free unacknowledged work early", async () => {
  const gate = Promise.withResolvers<{ rows: [] }>();
  const calls = new HostBusinessCalls({ "session/workbenchDirectory": () => gate.promise });
  const pending = Array.from({ length: 512 }, (_, i) => {
    const run = calls.run(String(i), "session/workbenchDirectory", {});
    calls.revoke(String(i));
    return run;
  });
  expect(calls.health()).toEqual({ pending: 512 });
  await expect(calls.run("overflow", "session/workbenchDirectory", {})).rejects.toThrow("Too many");
  gate.resolve({ rows: [] });
  expect((await Promise.allSettled(pending)).every((r) => r.status === "rejected")).toBe(true);
  expect(calls.health()).toEqual({ pending: 0 });
});

test("a withdrawn brief mark never reaches disk and an acknowledged mark survives a fresh reader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codeshell-brief-grants-"));
  try {
    const open = () => {
      const store = storedMimiProactiveState(dir);
      return new HostBusinessCalls<Pick<BusinessMethods, "mimi/proactiveState">>({
        "mimi/proactiveState": (call, { permit }) => store({ call, permit }),
      });
    };
    const calls = open();
    const mark: MimiProactiveChange = { type: "markBrief", kind: "morning", at: 100, day: 0 };
    // The store queues publication and claims the permit at the atomic rename.
    const pending = calls.run("1", "mimi/proactiveState", mark);
    calls.revoke("1");
    await expect(pending).rejects.toThrow("revoked");
    expect(await readdir(dir)).toEqual([]);

    expect(await calls.run("2", "mimi/proactiveState", mark)).toEqual({ committed: true });
    calls.revoke("2");
    expect(await open().run("3", "mimi/proactiveState", { type: "read" })).toMatchObject({
      state: { briefs: { morning: { sentAt: mark.at, day: mark.day } } },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
