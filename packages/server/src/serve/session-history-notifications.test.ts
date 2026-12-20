import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFixtureNetworkGuard } from "../../../../tests/helpers/network-fixture.js";

test("零订阅的 Hub 只投影带游标的输出，两个独立数据根各自读取重定位的会话日志", async () => {
  const home = mkdtempSync(join(tmpdir(), "hub-history-notify-"));
  const guard = installFixtureNetworkGuard();
  // 只驱动已注册的 worker 行处理器，不监听端口或启动引擎。
  const listen = spyOn(Server.prototype, "listen").mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    const ready = args.at(-1);
    if (typeof ready === "function") ready();
    return this;
  });
  try {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { SessionOutputJournal } = await import("@cjhyy/code-shell-core/internal");
    const { sqliteDriver } = await import("@cjhyy/code-shell-core/internal/storage");
    const { WorkerBridgeCore } = await import("../worker-bridge-core.js");
    const { startHeadlessServer } = await import("./headless-server.js");
    const subscriptions = spyOn(WorkerBridgeCore.prototype, "subscribeLines");
    try {
      for (const name of ["hub-a", "hub-b"]) {
        const cwd = join(home, name);
        const dataDir = join(home, "data", name);
        const workerDataRoot = join(home, "runtime", name);
        const sessions = join(workerDataRoot, "sessions");
        mkdirSync(cwd);
        const manager = new SessionManager(sessions);
        const append = (id: string, suffix?: string) => {
          const { state } = manager.create(cwd, "fixture", "fixture", id);
          manager.startSessionRun(state, "run");
          const journal = new SessionOutputJournal(sessions, id, "run");
          const cursor = journal.append({ type: "text_delta", runId: "run", text: name + id });
          if (suffix) journal.append({ type: "text_delta", runId: "run", text: suffix });
          return cursor;
        };
        const outputCursor = append("published");
        const earlierCursor = append("second", "续写");
        append("live");
        const server = await startHeadlessServer({
          authMode: "hub",
          cwd,
          dataDir,
          workerDataRoot,
          workerEntryPath: join(home, "unused"),
          port: 0,
        });
        const route = subscriptions.mock.calls.at(-1)![0];
        const emit = (sessionId: string, event: unknown) =>
          route(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "agent/streamEvent",
              params: { sessionId, event },
            }),
          );
        const historyPath = join("session-v2", "history-2.sqlite");
        const file = join(dataDir, historyPath);
        try {
          expect(server.tabCount()).toBe(0);
          emit("live", { type: "session_user_message", text: "未提交" });
          emit("live", { type: "thinking_delta", text: "未提交" });
          emit("live", { type: "text_delta", outputCursor: "" });
          emit("live", { type: "text_delta", outputCursor: "  " });
          expect(existsSync(file)).toBe(false);
          emit("published", { type: "text_delta", text: "非日志内容", outputCursor });
          emit("second", { type: "output_checkpoint", outputCursor: earlierCursor });
          route(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "host/sessionIndexChanged",
              params: { ids: ["live"] },
            }),
          );
        } finally {
          await server.close();
        }
        expect(existsSync(join(workerDataRoot, historyPath))).toBe(false);
        expect(existsSync(file)).toBe(true);
        const db = sqliteDriver()!(file, true);
        try {
          expect(
            db.all("SELECT sessionId, nextSequence FROM projection_state ORDER BY sessionId"),
          ).toEqual([
            { sessionId: "published", nextSequence: 2 },
            { sessionId: "second", nextSequence: 3 },
          ]);
          expect(
            db.all(
              "SELECT json_extract(json, '$.text.text') AS text FROM items ORDER BY sessionId",
            ),
          ).toEqual([{ text: name + "published" }, { text: name + "second续写" }]);
        } finally {
          db.close();
        }
      }
    } finally {
      subscriptions.mockRestore();
    }
  } finally {
    listen.mockRestore();
    guard.restore();
    rmSync(home, { recursive: true, force: true });
  }
});
