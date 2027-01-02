import { test, expect } from "bun:test";
import { SessionSettingsQueue } from "./app/sessionSettingsQueue";
import { WorkbenchDirectory } from "./workbenchDirectory";
import { directoryRow } from "./test-utils/directory.fixture";

test("a team launch follows its exact draft ids without carrying draft authority into the directory", () => {
  const view = new WorkbenchDirectory();
  const teamView = { name: "Team", leadSessionId: "lead", roster: [
    { profileName: "lead", label: "Lead", sessionId: "lead" },
    { profileName: "worker", label: "Worker", sessionId: "worker" },
  ] };
  for (const id of ["lead", "worker"]) {
    view.addDraft("p", { id, teamView, title: "Team", createdAt: 1, updatedAt: 1,
      sessionBrief: "private", sessionMessagePlan: { members: ["worker"] }, pendingFirstRun: true }, false);
  }
  view.publish([directoryRow("lead"), directoryRow("worker"), directoryRow("other")]);
  const [lead, worker, other] = view.project("p").sessions;
  expect(lead.teamView).toBe(teamView);
  expect(worker.teamView).toBe(teamView);
  expect(other.teamView).toBeUndefined();
  expect(lead.sessionMessagePlan).toBeUndefined();
  expect(worker.sessionBrief).toBeUndefined();
  view.publish([{ ...directoryRow("lead"), projectId: "another" }]);
  expect(view.project("another").sessions[0].teamView).toBeUndefined();
});

test("每个窗口只持久化自己的选中 ID，启动核实后恢复，其他窗口改名不跳转，远端删除清空", () => {
  const saved = new Map<string, string>();
  const open = (key: string) =>
    new WorkbenchDirectory({
      read: () => saved.get(key) ?? null,
      write: (id) => {
        if (id) saved.set(key, id);
        else saved.delete(key);
      },
    });
  const a = open("a"),
    b = open("b");
  const rows = [directoryRow("s1"), directoryRow("s2")];
  for (const view of [a, b]) view.publish(rows);
  a.select("p", "s1");
  b.select("p", "s2");
  expect([...saved]).toEqual([
    ["a", "s1"],
    ["b", "s2"],
  ]);
  const next = open("a");
  expect(next.project("p").activeSessionId).toBeNull();
  next.publish(rows);
  expect(next.project("p").activeSessionId).toBe("s1");
  const renamed = [rows[0]!, { ...rows[1]!, title: "elsewhere" }];
  for (const view of [next, b]) view.publish(renamed);
  expect(next.project("p").sessions[1]?.title).toBe("elsewhere");
  expect(next.project("p").activeSessionId).toBe("s1");
  expect(b.project("p").activeSessionId).toBe("s2");
  next.publish(renamed.slice(1));
  expect(next.project("p").activeSessionId).toBeNull();
  expect([...saved]).toEqual([["b", "s2"]]);
});
test("刷新期间旧窗口收到撤销立即隐藏群聊，由新目录核实选中项", () => {
  let saved: string | null = "lead";
  const open = () => new WorkbenchDirectory({
    read: () => saved,
    write: (id) => { saved = id; },
  });
  const rows = [directoryRow("lead"), directoryRow("worker")];
  const view = open();
  view.publish(rows);
  expect(view.project("p").activeSessionId).toBe("lead");
  view.beginNavigation();
  view.publish(rows.slice(1), undefined, undefined, (id) => id === "lead");
  expect(view.project("p").activeSessionId).toBeNull();
  expect(view.project("p").sessions.map((s) => s.id)).toEqual(["worker"]);
  expect(saved).toBe("lead");
  const next = open();
  expect(next.project("p").activeSessionId).toBeNull();
  next.publish(rows);
  expect(next.project("p").activeSessionId).toBe("lead");
  // A cancelled navigation reuses the document with a new port.
  view.rebind();
  view.publish(rows);
  expect(view.project("p").activeSessionId).toBe("lead");
  view.publish(rows.slice(1));
  expect(saved).toBeNull();
});
test.each([null, "archived", "missing"])("启动时 %s 进入草稿，不选第一条", (id) => {
  const view = new WorkbenchDirectory({ read: () => id, write: () => {} });
  view.publish([directoryRow("first"), { ...directoryRow("archived"), archivedAt: 1 }]);
  expect(view.project("p").activeSessionId).toBeNull();
  expect(view.select("p", "archived").activeSessionId).toBeNull();
  expect(view.select("p", "missing").activeSessionId).toBeNull();
});
test("目录只接受已授权的正式行，重连清掉草稿凭据，写满时选择仍然生效", () => {
  const view = new WorkbenchDirectory({
    read: () => null,
    write: () => {
      throw Error("quota");
    },
  });
  view.publish([directoryRow("s1")]);
  view.select("p", "s1");
  view.addDraft(
    "p",
    { id: "member", createdAt: 1, updatedAt: 1, title: "planned", pendingFirstRun: true },
    false,
  );
  expect(view.project("p").activeSessionId).toBe("s1");
  expect(view.project("p").sessions).toHaveLength(2);
  view.publish([directoryRow("member"), directoryRow("s1")]);
  expect(view.project("p").sessions).toHaveLength(2);
  expect(view.project("p").sessions[0]?.pendingFirstRun).toBeUndefined();
  view.disconnect();
  expect(view.project("p").sessions).toEqual([]);
});

test("新项目首次发送期间重复发布旧目录不丢选中项，撤销可见性仍清空", () => {
  const view = new WorkbenchDirectory();
  const unassigned = "session-v2:unassigned";
  view.publish([], unassigned, [unassigned]);
  view.addDraft(
    "p",
    { id: "first", createdAt: 1, updatedAt: 1, title: "first", pendingFirstRun: true },
    true,
  );
  view.publish([], unassigned, [unassigned]);
  expect(view.project("p").activeSessionId).toBe("first");
  view.publish([directoryRow("first")], unassigned, [unassigned, "p"]);
  expect(view.project("p").activeSessionId).toBe("first");
  expect(view.project("p").sessions[0]?.engineSessionId).toBe("first");
  view.publish([], unassigned, [unassigned]);
  expect(view.project("p").sessions).toEqual([]);
  expect(view.project("p").activeSessionId).toBeNull();
});

test("并发设置按会话串行，失败不会阻断后续设置，合并同一笔待处理写入", async () => {
  const view = new SessionSettingsQueue();
  const events: string[] = [];
  const first = Promise.withResolvers<void>();
  const apply = (value: string) =>
    view.configure("one", { model: value }, async () => {
      events.push(value);
      if (value === "a") await first.promise;
    });
  const a = apply("a"),
    again = apply("a"),
    b = apply("b");
  await view.configure("two", { model: "c" }, async () => {
    events.push("c");
  });
  expect(events).toEqual(["a", "c"]);
  first.reject(Error("revoked"));
  expect((await Promise.allSettled([a, again, b])).map((r) => r.status)).toEqual([
    "rejected",
    "rejected",
    "fulfilled",
  ]);
  expect(events).toEqual(["a", "c", "b"]);
});

test("first registration persists one metadata operation before refreshing the directory", async () => {
  const view = new WorkbenchDirectory();
  const calls: string[] = [];
  view.attach(async () => {
    calls.push("refresh");
    return true;
  });
  const port = {
    hostId: "host",
    verify() {},
    client: {
      async updateMeta(input: { operationId: string }) {
        calls.push(input.operationId);
        if (calls.length < 3) throw Object.assign(Error("busy"), { code: -32012 });
      },
    },
  };
  await view.bindRegistered(port, "s", { modelSource: "default" });
  expect(calls[0]).toBeTruthy();
  expect(calls).toEqual([calls[0], calls[0], calls[0], "refresh"]);
});

test("a revoked registration is never replayed", async () => {
  const view = new WorkbenchDirectory();
  let attempts = 0;
  const port = {
    hostId: "host",
    verify() {},
    client: {
      async updateMeta() {
        attempts++;
        throw Object.assign(Error("revoked"), { code: -32010 });
      },
    },
  };
  await expect(view.bindRegistered(port, "s", { pinned: true })).rejects.toMatchObject({
    code: -32010,
  });
  expect(attempts).toBe(1);
});
