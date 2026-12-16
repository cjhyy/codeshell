import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { createSessionIndex } from "./session-index.js";

function fixture(request: (command: string, payload: unknown) => Promise<unknown>, enabled = true) {
  const root = mkdtempSync(join(tmpdir(), "session-history-notify-"));
  const maintenanceCommands: string[] = [];
  const storage = Promise.resolve({ mode: "sqlite", request } as StateStorage);
  const maintenance = Promise.resolve({
    mode: "sqlite",
    async request(command: string) {
      maintenanceCommands.push(command);
      return true;
    },
  } as StateStorage);
  const index = createSessionIndex(root, {
    storage,
    maintenance,
    historyDirectory: enabled ? join(root, "session-v2") : undefined,
  });
  return {
    index,
    maintenanceCommands,
    async dispose() {
      await index.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("同批合并，投影期间的追加排在已等待的会话之后，关闭前处理完已接收的通知", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: unknown[] = [];
  const f = fixture(async (command, payload) => {
    calls.push([command, payload]);
    if (calls.length === 1) await gate;
  });
  try {
    const burst = (id: string) => {
      for (let i = 0; i < 1000; i++) f.index.outputPublished(id);
    };
    burst("one");
    await tick();
    burst("two");
    burst("one");
    burst("two");
    await tick();
    expect(calls).toEqual([["session-history/project", "one"]]);
    let closed = false;
    const closing = f.index.close().then(() => (closed = true));
    burst("late");
    await tick();
    expect(closed).toBe(false);
    release();
    await closing;
    burst("later");
    await tick();
    expect(calls).toEqual(["one", "two", "one"].map((id) => ["session-history/project", id]));
    expect(f.maintenanceCommands).toEqual(["sessions/reconcile"]);
  } finally {
    release();
    await f.dispose();
  }
});

test("业务线程拒绝、同步抛错或不可用时不空转，后来的通知仍能继续", async () => {
  const calls: unknown[] = [];
  const f = fixture((_command, payload) => {
    calls.push(payload);
    if (calls.length === 1) return Promise.reject(new Error("队列已满"));
    if (calls.length === 2) throw new Error("存储已停止");
    return Promise.resolve({ status: "unavailable" });
  });
  try {
    for (const id of ["a", "b", "c"]) f.index.outputPublished(id);
    await tick();
    await tick();
    expect(calls).toEqual(["a", "b", "c"]);
    f.index.outputPublished("a");
    await tick();
    expect(calls).toEqual(["a", "b", "c", "a"]);
  } finally {
    await f.dispose();
  }
});

test("未配置的目录索引不会向业务线程发出历史命令", async () => {
  const calls: string[] = [];
  const f = fixture(async (command) => calls.push(command), false);
  try {
    f.index.outputPublished("one");
    await f.index.changed("one");
    await f.index.close();
    expect(calls).toEqual([]);
    expect(f.maintenanceCommands).toEqual(["sessions/reconcile", "sessions/reconcile"]);
  } finally {
    await f.dispose();
  }
});
