import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { ActivityHistoryWorker } from "../../main/activity-history-worker-client.js";
import { scopedConfigurationReads } from "../../main/desktop-host/scoped-configuration-reads.js";
import { DesktopHostServer, type DesktopHostMethod } from "../../main/desktop-host/server.js";
import { getProjectStore } from "../../main/project-store.js";
import type { RpcResponse } from "../../shared/desktop-host-protocol.js";
import { workbenchSettings } from "./workbench-settings.js";

test("a window learns which settings file is damaged, and can save again once it is repaired", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "workbench-settings-")));
  const project = join(base, "project");
  const file = join(project, ".code-shell", "settings.json");
  mkdirSync(join(base, "tasks"));
  mkdirSync(join(project, ".code-shell"), { recursive: true });
  const projects = getProjectStore();
  const { id: projectId } = await projects.createFromPath(project);
  const storage = openStateStorage(join(base, "sessions"), {
    workerUrl: new URL("../../main/task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("../../main/desktop-host/storage-reader.ts", import.meta.url),
    workerConfig: {
      taskInboxDirectory: join(base, "tasks"),
      historyDirectory: join(base, "history"),
    },
  });
  const noSessions = async () => ({ sessions: [], nextCursor: null });
  const settings = workbenchSettings(
    storage,
    noSessions,
    (context) => server.reserveDocumentCommit(context.identity, context),
    (requestId) => settings.receive({ type: "settings-refreshed", requestId, ok: true }),
  );
  const server = new DesktopHostServer(
    "test",
    new Map<string, DesktopHostMethod>([
      ...scopedConfigurationReads(noSessions, {} as ActivityHistoryWorker),
      ["settings/patch", settings.method],
    ]),
  );
  const waiting = new Map<unknown, (reply: RpcResponse) => void>();
  let receive!: (event: { data: unknown; ports: [] }) => void;
  server.bind(
    { webContentsId: 1, frameGeneration: 1, frameToken: "fixture", windowKind: "workbench" },
    {
      on: (event, listener) => void (event === "message" && (receive = listener)),
      start() {},
      close() {},
      postMessage: (message) => waiting.get((message as RpcResponse).id)?.(message as RpcResponse),
    },
  );
  let next = 0;
  const ask = (method: string, params: Record<string, unknown>) =>
    new Promise<RpcResponse>((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      receive({ data: { jsonrpc: "2.0", id, method, params }, ports: [] });
    });
  const target = { projectId };
  const read = () => ask("settings/project", { target });
  const save = () =>
    ask("settings/patch", { scope: "project", target, patch: { agent: { userProfile: "new" } } });
  try {
    await ask("initialize", { protocolVersions: ["2.0"] });
    writeFileSync(file, '{ "secret": "not-a-real-key"');

    for (const failure of [await read(), await save()]) {
      expect(failure.error?.message).toContain(`${file} is damaged`);
      expect(failure.error?.message).not.toContain("not-a-real-key");
    }
    expect((await save()).error?.message).toContain(`${file}.corrupt-`);
    expect(readFileSync(file, "utf8")).toBe('{ "secret": "not-a-real-key"');

    writeFileSync(file, '{ "secret": "not-a-real-key" }');
    expect((await save()).error).toBeUndefined();
    expect((await read()).result).toEqual({
      secret: "not-a-real-key",
      agent: { userProfile: "new" },
    });
  } finally {
    settings.close();
    await (await storage).close();
    await projects.remove(projectId);
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);
