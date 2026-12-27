import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import {
  approvePlugin,
  reviewNativePlugin,
  sessionsRoot,
  setNativePluginHostCapability,
} from "@cjhyy/code-shell-core";
import {
  CronStore,
  installPluginFromPath,
  resolveNoRepoCwd,
} from "@cjhyy/code-shell-core/internal";
import { AUTOMATION_ARCHIVED_SESSION_REASON } from "../../main/automation-authority.js";
import { __resetProjectStoreForTest } from "../../main/project-store.js";
import { HostScheduler } from "./host-scheduler.js";
import { CronPeer, nodeCronPort } from "./peer.js";
import { attachCronStorage } from "./storage-owner.js";
import type { CronNotice } from "./execution-receipts.js";

const engines = {
  run: async () => {
    throw Error("No scheduled run expected");
  },
};
const permit = () => new Int32Array(new SharedArrayBuffer(4));

test("native plugin schedules use the Host store and recheck the live worker and grant", async () => {
  const home = await mkdtemp(join(tmpdir(), "cron-plugin-"));
  const previous = process.env.HOME;
  const previousStore = process.env.CODE_SHELL_HOME;
  const file = join(home, "cron.json");
  const channel = new MessageChannel();
  const owner = attachCronStorage(channel.port2, file);
  const scheduler = new HostScheduler(channel.port1, engines);
  const link = new MessageChannel();
  const installKey = "fixture-job@local";
  let current = true;
  let revoke = false;
  let lockUntil = 0;
  let unlocked: Promise<number | null> | undefined;
  const native = new CronPeer(nodeCronPort(link.port2), (method, input) => {
    if (method !== "authorize") return;
    if (lockUntil) {
      // Hold the same directory lock as another CronStore writer until the request expires.
      mkdirSync(home + ".lock");
      const child = spawn(process.execPath, [
        "-e",
        'setTimeout(() => require("node:fs").rmdirSync(process.argv[1]), Number(process.argv[2]) - Date.now())',
        home + ".lock",
        String(lockUntil),
      ]);
      unlocked = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      lockUntil = 0;
    }
    if (revoke) setNativePluginHostCapability(installKey, "automations", false);
    return input === "live-worker" && current;
  });
  const sessionId = "s-native-plugin-schedule";
  try {
    process.env.HOME = home;
    process.env.CODE_SHELL_HOME = join(home, "data");
    __resetProjectStoreForTest();
    const dir = join(sessionsRoot(), sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({ sessionId, cwd: resolveNoRepoCwd() }),
    );
    const source = join(home, "source");
    await mkdir(join(source, ".codeshell-plugin"), { recursive: true });
    await writeFile(
      join(source, ".codeshell-plugin/plugin.json"),
      JSON.stringify({
        schemaVersion: 2,
        apiVersion: 1,
        main: "./index.mjs",
        hostCapabilities: ["automations"],
      }),
    );
    await writeFile(join(source, "index.mjs"), "export default { setup() {} }");
    await installPluginFromPath(source, "fixture-job", "1.0.0");
    approvePlugin(installKey);
    setNativePluginHostCapability(installKey, "automations", true);
    const digest = reviewNativePlugin(installKey)[0]!.capabilityGrantDigest!;
    scheduler.bind(nodeCronPort(link.port1), "");
    const invoke = (requestId: string, expiresAtMs = Date.now() + 4000) =>
      scheduler.command(
        {
          method: "nativePlugin",
          input: {
            installKey,
            digest,
            expiresAtMs,
            requestId,
            grantId: "live-worker",
            sessionId,
            operation:
              requestId === "list"
                ? { method: "list" }
                : {
                    method: "create",
                    input: { name: requestId, schedule: "1h", prompt: "local fixture" },
                  },
          },
        },
        permit(),
        new AbortController().signal,
      );
    const first = await invoke("first");
    expect(first).toMatchObject({ name: "first" });
    expect(first).not.toHaveProperty("prompt");
    expect(await invoke("first")).toEqual(first);
    expect(await invoke("list")).toEqual([first]);
    const failure = (error: Error) => error.message;
    expect(await invoke("late", Date.now() - 1).catch(failure)).toBe("TIMEOUT");
    lockUntil = Date.now() + 500;
    const delayed = await invoke("blocked", lockUntil - 100).catch(failure);
    expect(await unlocked).toBe(0);
    expect(delayed).toBe("TIMEOUT");
    current = false;
    expect(await invoke("replaced").catch(failure)).toBe("CANCELLED");
    current = true;
    revoke = true;
    expect(await invoke("revoked").catch(failure)).toBe("PERMISSION_DENIED");
    expect(new CronStore(file).load()).toMatchObject([
      { name: "first", permissionLevel: "read-only" },
    ]);
  } finally {
    await scheduler.close();
    native.close();
    owner.close();
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    if (previousStore === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previousStore;
    __resetProjectStoreForTest();
    await rm(home, { recursive: true, force: true });
  }
});

test("commands before native binding await the loaded store and keep their originating document grant", async () => {
  const root = await mkdtemp(join(tmpdir(), "cron-cold-start-"));
  const file = join(root, "cron.json");
  const store = new CronStore(file);
  const storageChannel = new MessageChannel();
  const owner = attachCronStorage(storageChannel.port2, file);
  const scheduler = new HostScheduler(storageChannel.port1, engines);
  const nativeChannel = new MessageChannel();
  const native = new CronPeer(nodeCronPort(nativeChannel.port2), () => true);
  try {
    store.save([
      {
        id: "seed",
        name: "seed",
        enabled: false,
        schedule: "1h",
        prompt: "seed",
        runCount: 0,
        createdAt: 1,
      },
    ]);
    const live = new AbortController();
    const read = scheduler.command({ method: "list", input: undefined }, permit(), live.signal);
    const create = (name: string, signal: AbortSignal) =>
      scheduler.command(
        {
          method: "create",
          input: { name, schedule: "1h", prompt: name },
        },
        permit(),
        signal,
      );
    const added = create("first command", live.signal);
    const revoked = new AbortController();
    const abandoned = create("abandoned", revoked.signal);
    revoked.abort(Error("Document navigated"));
    await expect(abandoned).rejects.toThrow("Document navigated");
    scheduler.bind(nodeCronPort(nativeChannel.port1), "");
    expect(await read).toContainEqual(expect.objectContaining({ id: "seed" }));
    expect(await added).toMatchObject({ name: "first command" });
    expect(
      store
        .load()
        .map((item) => item.name)
        .sort(),
    ).toEqual(["first command", "seed"]);
  } finally {
    await scheduler.close();
    native.close();
    owner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("closing an unbound Host releases a waiting workbench", async () => {
  const channel = new MessageChannel();
  const scheduler = new HostScheduler(channel.port1, engines);
  try {
    const read = scheduler.command(
      { method: "list", input: undefined },
      permit(),
      new AbortController().signal,
    );
    const closed = scheduler.close();
    await expect(read).rejects.toThrow("scheduler is closed");
    await closed;
  } finally {
    channel.port2.close();
  }
});

const starts: Array<[string, (attempt: number) => boolean, number]> = [
  [
    "fails once",
    (attempt) => {
      if (attempt === 1) throw Error("cron store is locked");
      return true;
    },
    2,
  ],
  ["cannot load the tasks once", (attempt) => attempt > 1, 2],
  // Every command then reports why, instead of the Host waiting for good.
  ["never loads the tasks", () => false, 3],
];
for (const [name, start, attempts] of starts) {
  test(`a storage start that ${name} is retried and brings the scheduler online`, async () => {
    const storageChannel = new MessageChannel();
    let attempt = 0;
    const storage = new CronPeer(nodeCronPort(storageChannel.port2), (method) =>
      method === "start" ? start(++attempt) : method === "command" ? [] : true,
    );
    const scheduler = new HostScheduler(storageChannel.port1, engines, [1, 1]);
    const nativeChannel = new MessageChannel();
    const online = Promise.withResolvers<void>();
    const native = new CronPeer(nodeCronPort(nativeChannel.port2), (method) => {
      if (method === "online") online.resolve();
      return true;
    });
    try {
      scheduler.bind(nodeCronPort(nativeChannel.port1), "");
      await online.promise;
      expect(attempt).toBe(attempts);
      expect(
        await scheduler.command(
          { method: "list", input: undefined },
          permit(),
          new AbortController().signal,
        ),
      ).toEqual([]);
    } finally {
      await scheduler.close();
      native.close();
      storage.close();
    }
  });
}

test("a scheduler whose start keeps failing accepts a replacement native adapter", async () => {
  const storageChannel = new MessageChannel();
  let failing = true;
  const storage = new CronPeer(nodeCronPort(storageChannel.port2), (method) => {
    if (method === "start" && failing) throw Error("cron store is locked");
    return method === "command" ? [] : true;
  });
  const scheduler = new HostScheduler(storageChannel.port1, engines, []);
  const first = new MessageChannel();
  const closed = Promise.withResolvers<void>();
  const firstNative = new CronPeer(
    nodeCronPort(first.port2),
    () => true,
    () => closed.resolve(),
  );
  const second = new MessageChannel();
  const online = Promise.withResolvers<void>();
  const secondNative = new CronPeer(nodeCronPort(second.port2), (method) => {
    if (method === "online") online.resolve();
    return true;
  });
  try {
    scheduler.bind(nodeCronPort(first.port1), "");
    await closed.promise;
    failing = false;
    scheduler.bind(nodeCronPort(second.port1), "");
    await online.promise;
  } finally {
    await scheduler.close();
    firstNative.close();
    secondNative.close();
    storage.close();
  }
});

for (const name of ["cron.json", "cron-deliveries.json"]) {
  test(`a damaged ${name} does not hold up the Host, and tasks run once it is repaired`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cron-damaged-"));
    const file = join(root, "cron.json");
    new CronStore(file).save([
      {
        id: "report",
        name: "report",
        enabled: true,
        schedule: "100",
        prompt: "report",
        runCount: 0,
        createdAt: 1,
      },
    ]);
    const damaged = join(root, name);
    const saved =
      name === "cron.json" ? await readFile(file) : JSON.stringify({ version: 1, receipts: [] });
    await writeFile(damaged, "{ damaged");
    const storageChannel = new MessageChannel();
    const owner = attachCronStorage(storageChannel.port2, file);
    const ran = Promise.withResolvers<void>();
    const scheduler = new HostScheduler(
      storageChannel.port1,
      {
        run: async () => {
          ran.resolve();
          return { text: "", reason: "completed" };
        },
      },
      [1],
    );
    const nativeChannel = new MessageChannel();
    const online = Promise.withResolvers<void>();
    const native = new CronPeer(nodeCronPort(nativeChannel.port2), (method) => {
      if (method === "online") online.resolve();
      return true;
    });
    const list = () =>
      scheduler.command(
        { method: "list", input: undefined },
        permit(),
        new AbortController().signal,
      );
    try {
      scheduler.bind(nodeCronPort(nativeChannel.port1), "");
      // Main waits for this before it starts reminders and result notifications.
      await online.promise;
      await expect(list()).rejects.toThrow();
      expect(await readFile(damaged, "utf8")).toBe("{ damaged");
      await writeFile(damaged, saved);
      await ran.promise;
      expect(await list()).toMatchObject([{ id: "report" }]);
    } finally {
      await scheduler.close();
      native.close();
      owner.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a run can be cancelled while its task file is damaged", async () => {
  const root = await mkdtemp(join(tmpdir(), "cron-cancel-damaged-"));
  const file = join(root, "cron.json");
  const store = new CronStore(file);
  store.save([
    {
      id: "report",
      name: "report",
      enabled: false,
      schedule: "1h",
      prompt: "report",
      runCount: 0,
      createdAt: 1,
    },
  ]);
  // Another host owns the timers, so this one only runs what is started here.
  const other = store.schedulerOwner(() => {});
  expect(other.acquire()).toBe(true);
  const storageChannel = new MessageChannel();
  const owner = attachCronStorage(storageChannel.port2, file);
  const running = Promise.withResolvers<void>();
  const scheduler = new HostScheduler(storageChannel.port1, {
    run: (_job, _searchPath, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ text: "", reason: "aborted" }));
        running.resolve();
      }),
  });
  const nativeChannel = new MessageChannel();
  const native = new CronPeer(nodeCronPort(nativeChannel.port2), () => true);
  const command = (method: "runNow" | "cancel") =>
    scheduler.command({ method, input: "report" }, permit(), new AbortController().signal);
  try {
    scheduler.bind(nodeCronPort(nativeChannel.port1), "");
    expect(await command("runNow")).toBe(true);
    await running.promise;
    await writeFile(file, "{ damaged");
    other.close();
    expect(await command("cancel")).toBe(true);
  } finally {
    await scheduler.close();
    native.close();
    owner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an existing job bound to an archived session stops in storage before native execution", async () => {
  const root = await mkdtemp(join(tmpdir(), "cron-archived-"));
  const file = join(root, "cron.json");
  const store = new CronStore(file);
  const sessionId = "s-archived-automation-fixture";
  const sessionDir = join(sessionsRoot(), sessionId);
  const storageChannel = new MessageChannel();
  const owner = attachCronStorage(storageChannel.port2, file);
  const scheduler = new HostScheduler(storageChannel.port1, engines);
  const nativeChannel = new MessageChannel();
  const notification = Promise.withResolvers<CronNotice>();
  let executions = 0;
  const native = new CronPeer(nodeCronPort(nativeChannel.port2), (method, input) => {
    if (method === "execute") executions++;
    if (method === "deliver") notification.resolve(input as CronNotice);
    return true;
  });
  try {
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, "state.json"),
      JSON.stringify({
        sessionId,
        cwd: root,
        archivedAt: Date.now(),
      }),
    );
    store.save([
      {
        id: "seed",
        name: "seed",
        enabled: true,
        schedule: "1h",
        prompt: "seed",
        runCount: 0,
        createdAt: 1,
        cwd: root,
        resumeSessionId: sessionId,
      },
    ]);
    scheduler.bind(nodeCronPort(nativeChannel.port1), "");
    expect(
      await scheduler.command(
        { method: "runNow", input: "seed" },
        permit(),
        new AbortController().signal,
      ),
    ).toBe(true);

    expect(await notification.promise).toMatchObject({
      type: "job_stopped",
      reason: AUTOMATION_ARCHIVED_SESSION_REASON,
    });
    expect(executions).toBe(0);
    expect(store.load()).toMatchObject([
      {
        id: "seed",
        enabled: false,
        resumeSessionId: sessionId,
        disabledReason: AUTOMATION_ARCHIVED_SESSION_REASON,
      },
    ]);
  } finally {
    await scheduler.close();
    native.close();
    owner.close();
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
