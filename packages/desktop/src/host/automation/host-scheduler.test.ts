import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { CronStore } from "@cjhyy/code-shell-core/internal";
import { AUTOMATION_ARCHIVED_SESSION_REASON } from "../../main/automation-authority.js";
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

test("a storage start that fails once is retried and brings the scheduler online", async () => {
  const storageChannel = new MessageChannel();
  let starts = 0;
  const storage = new CronPeer(nodeCronPort(storageChannel.port2), (method) => {
    if (method === "start" && ++starts === 1) throw Error("cron store is locked");
    return method === "command" ? [] : true;
  });
  const scheduler = new HostScheduler(storageChannel.port1, engines, [1]);
  const nativeChannel = new MessageChannel();
  const online = Promise.withResolvers<void>();
  const native = new CronPeer(nodeCronPort(nativeChannel.port2), (method) => {
    if (method === "online") online.resolve();
    return true;
  });
  try {
    scheduler.bind(nodeCronPort(nativeChannel.port1), "");
    await online.promise;
    expect(starts).toBe(2);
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
