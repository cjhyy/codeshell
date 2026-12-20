import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostBusinessCalls, claimBusinessCommit } from "../../host/composition/business-calls.js";
import { SessionCatalogStore } from "../session-catalog-store.js";

test("stuck ledger polls cannot consume the entire business queue and recover when drained", async () => {
  const gate = Promise.withResolvers<void>();
  const permits: Int32Array[] = [];
  const calls = new HostBusinessCalls({
    "mimi/noticeLedger": async (_, { permit }) => {
      permits.push(permit);
      await gate.promise;
      return { ok: true, value: [] };
    },
    "mobile/sessionV2Registered": (ids) => ids,
  });
  const pending: Promise<unknown>[] = [];
  for (let i = 0; i < 512; i++) {
    const id = String(i);
    pending.push(calls.run(id, "mimi/noticeLedger", {}).catch((error) => error.message));
    calls.revoke(id, true);
    calls.revoke(id, true);
  }
  expect(permits).toHaveLength(8);
  expect(permits.every((permit) => Atomics.load(permit, 0) === -1)).toBe(true);
  expect(calls.health()).toEqual({ pending: 8, blocked: "mimi/noticeLedger", expired: 8 });
  expect(await calls.run("other", "mobile/sessionV2Registered", ["live"])).toEqual(["live"]);
  gate.resolve();
  const results = await Promise.all(pending);
  expect(results[0]).toContain("no longer owns");
  expect(results.at(-1)).toContain("draining");
  expect(calls.health()).toEqual({ pending: 0 });
  expect(await calls.run("retry", "mimi/noticeLedger", {})).toEqual({ ok: true, value: [] });
});

test("document cancellations are not timeouts and never free unacknowledged work early", async () => {
  const gate = Promise.withResolvers<string[]>();
  const calls = new HostBusinessCalls({ "mobile/sessionV2Registered": () => gate.promise });
  const pending = Array.from({ length: 512 }, (_, i) => {
    const run = calls.run(String(i), "mobile/sessionV2Registered", []);
    calls.revoke(String(i));
    return run;
  });
  expect(calls.health()).toEqual({ pending: 512 });
  await expect(calls.run("overflow", "mobile/sessionV2Registered", [])).rejects.toThrow("Too many");
  gate.resolve([]);
  expect((await Promise.allSettled(pending)).every((r) => r.status === "rejected")).toBe(true);
  expect(calls.health()).toEqual({ pending: 0 });
});

test("a withdrawn catalog edit cannot create a draft, while an acknowledged edit survives a fresh reader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codeshell-catalog-grants-"));
  try {
    const file = join(dir, "catalog.json");
    const store = new SessionCatalogStore({ file });
    const wait = Promise.withResolvers<void>();
    const calls = new HostBusinessCalls({
      "operations/ledger": () => {
        throw new Error("Unexpected operation");
      },
      "catalog/load": () => store.load(),
      "catalog/importLegacy": (indices, grant) =>
        store.commitLegacy(indices, () => claimBusinessCommit(grant.permit)),
      "catalog/apply": async (patch, grant) => {
        await wait.promise;
        return store.commitPatch(patch, () => claimBusinessCommit(grant.permit));
      },
    });
    const patch = {
      projectKey: "project",
      upserts: [
        {
          id: "draft",
          values: { title: "Draft", createdAt: 1, updatedAt: 2, pendingFirstRun: true },
        },
      ],
    };
    const pending = calls.run("1", "catalog/apply", patch);
    calls.revoke("1");
    wait.resolve();
    await expect(pending).rejects.toThrow("revoked");
    expect((await store.load()).indices).toEqual({});
    await calls.run("2", "catalog/apply", patch);
    calls.revoke("2");
    expect((await new SessionCatalogStore({ file }).load()).indices.project.sessions[0].id).toBe(
      "draft",
    );
    await expect(calls.run("3", "__proto__", {})).rejects.toThrow("Unknown");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
