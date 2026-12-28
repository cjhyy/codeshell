import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectRegistry } from "./registry.js";
import { ProjectManager } from "./manager.js";
import type { CloudManagementSession } from "./control-authority.js";
import type { ProjectRuntimeConnection, ProjectRuntimeProvider } from "./types.js";

const origin = "https://accounts.example.test",
  cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture({ maxRunningPerOwner = 2, maxProjectsPerOwner = 16 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-multi-manager-")),
    registry = new ProjectRegistry(directory, Date.now, { multiAccountOrigin: origin }),
    running = new Map<string, ProjectRuntimeConnection>(),
    signedOut = new Set<string>(),
    stopped: string[] = [];
  let ensureGate: (() => Promise<void>) | undefined,
    authorityGate: (() => Promise<void>) | undefined,
    stopGate: (() => Promise<void>) | undefined,
    failedStop: string | undefined;
  const provider: ProjectRuntimeProvider = {
    availability: async () => ({ available: true }),
    async ensure(record) {
      await ensureGate?.();
      const target = {
        url: "http://127.0.0.1:9001",
        username: record.runtimeUsername,
        password: record.runtimePassword,
        generation: record.generation,
      };
      running.set(record.id, target);
      return target;
    },
    async stop(record) {
      stopped.push(record.id);
      await stopGate?.();
      if (record.id === failedStop) throw Error("controlled stop failure");
      running.delete(record.id);
    },
    async status(record) {
      return running.has(record.id)
        ? { state: "running", url: running.get(record.id)!.url }
        : { state: "stopped" };
    },
    close: async () => {},
  };
  const manager = new ProjectManager({
    registry,
    provider,
    publicOrigin: () => "https://cloud.example.test",
    isSessionActive: (session) => !signedOut.has(session.id),
    revalidateSession: async () => {
      await authorityGate?.();
    },
    revokeProject: async () => {},
    maxRunning: 4,
    maxRunningPerOwner,
    maxProjectsPerOwner,
  });
  const session = (): CloudManagementSession => {
    const accountId = randomUUID();
    return {
      id: randomUUID(),
      kind: "cloud-management",
      audience: "https://cloud.example.test",
      installationId: registry.installationId,
      accountOrigin: origin,
      accountId,
      ownerId: registry.ensureAccountOwner(origin, accountId),
      managementEpoch: registry.multiAccount!.managementEpoch,
      expiresAt: Date.now() + 60000,
    };
  };
  cleanup.push(async () => {
    ensureGate = undefined;
    authorityGate = undefined;
    failedStop = undefined;
    await manager.close();
    registry.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    manager,
    registry,
    running,
    signedOut,
    stopped,
    alice: session(),
    bob: session(),
    pauseEnsure: (gate: () => Promise<void>) => {
      ensureGate = gate;
    },
    pauseAuthority: (gate: () => Promise<void>) => {
      authorityGate = gate;
    },
    pauseStop: (gate: () => Promise<void>) => {
      stopGate = gate;
    },
    failStop: (id: string) => {
      failedStop = id;
    },
  };
}

test("owner project and running quotas do not consume another owner's quota", async () => {
  const f = fixture({ maxRunningPerOwner: 1, maxProjectsPerOwner: 2 }),
    first = f.manager.create(f.alice, "A1"),
    second = f.manager.create(f.alice, "A2"),
    third = f.manager.create(f.bob, "B1");
  expect(() => f.manager.create(f.alice, "A3")).toThrow("每个账号最多创建 2");
  expect(() => f.manager.get(f.bob, first.id)).toThrow();
  expect(() => f.manager.list({ ...f.alice, ownerId: randomUUID() })).toThrow();
  await f.manager.start(f.alice, first.id);
  await expect(f.manager.start(f.alice, second.id)).rejects.toThrow("每个账号最多同时运行 1");
  await f.manager.start(f.bob, third.id);
  await f.manager.stop(f.alice, first.id);
  expect(f.running.has(first.id)).toBe(false);
  expect(f.running.has(third.id)).toBe(true);
  expect(f.manager.get(f.bob, third.id).status).toBe("running");
  expect(f.stopped).not.toContain(third.id);
});

test("session revocation fences a start waiting for authority before creating any runtime", async () => {
  const f = fixture(),
    project = f.manager.create(f.alice, "Pending"),
    gate = deferred();
  f.pauseAuthority(() => gate.promise);
  const start = f.manager.start(f.alice, project.id);
  void start.catch(() => {});
  f.signedOut.add(f.alice.id);
  gate.resolve();
  await expect(start).rejects.toThrow("登录已过期");
  expect(f.running.size).toBe(0);
  expect(f.registry.getAccount(f.alice.ownerId, project.id).generation).toBe(0);
});

test("session revocation stops late runtime readiness while leaving another account running", async () => {
  const f = fixture(),
    a = f.manager.create(f.alice, "Pending A"),
    b = f.manager.create(f.bob, "Running B");
  await f.manager.start(f.bob, b.id);
  const gate = deferred(),
    entered = deferred();
  f.pauseEnsure(async () => {
    entered.resolve();
    await gate.promise;
  });
  const start = f.manager.start(f.alice, a.id);
  void start.catch(() => {});
  await entered.promise;
  f.signedOut.add(f.alice.id);
  gate.resolve();
  await expect(start).rejects.toThrow("登录已过期");
  expect(f.running.has(a.id)).toBe(false);
  expect(f.running.has(b.id)).toBe(true);
  expect(f.registry.getAccount(f.alice.ownerId, a.id).status).toBe("stopped");
});

test("a stop that begins while a start is being authorized leaves no unrecorded runtime", async () => {
  // A start asks for authority several times. The stop begins as one of them is answered, and
  // takes less time than the next.
  for (let interrupted = 1, checks = 1; interrupted <= checks; interrupted += 1) {
    const f = fixture(),
      { id } = f.manager.create(f.alice, "Work");
    await f.manager.start(f.alice, id);
    let stop: Promise<void> | undefined;
    checks = 0;
    f.pauseAuthority(async () => {
      await Bun.sleep(20);
      if (++checks === interrupted) stop = f.manager.stopAfterRevocationFailure(id);
    });
    f.pauseStop(() => Bun.sleep(5));
    await f.manager.start(f.alice, id).catch(() => {});
    await stop;
    const recorded = f.manager.get(f.alice, id).status;
    expect({ interrupted, recorded }).toEqual({
      interrupted,
      recorded: f.running.has(id) ? "running" : "stopped",
    });
  }
});

test("a failed termination after revocation is reported without stopping other accounts", async () => {
  const f = fixture(),
    a = f.manager.create(f.alice, "A"),
    b = f.manager.create(f.bob, "B");
  await f.manager.start(f.alice, a.id);
  await f.manager.start(f.bob, b.id);
  f.failStop(a.id);
  await expect(f.manager.stopAfterRevocationFailure(a.id)).rejects.toThrow("尚未确认停止");
  expect(f.manager.get(f.alice, a.id).status).toBe("error");
  expect(f.running.has(b.id)).toBe(true);
  expect(f.stopped).not.toContain(b.id);
});
