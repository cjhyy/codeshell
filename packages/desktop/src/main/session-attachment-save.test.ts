import { expect, test } from "bun:test";
import type { DesktopHostIdentity } from "../shared/desktop-host-protocol.js";
import { sessionAttachmentSaves } from "./session-attachment-save.js";

type Call = { method: string; input: any; aborted: boolean };
const sender = { id: 7 } as never;

// 模拟原生对话框与 Host 私有调用；不打开真实对话框，也不写盘。
function harness(prepare: unknown = { status: "ok", ticket: "t1", name: "安全名.txt" }) {
  let identity: DesktopHostIdentity = {
    webContentsId: 7,
    frameToken: "f1",
    frameGeneration: 1,
    windowKind: "workbench",
  };
  let document = new AbortController();
  let revoked = false;
  const calls: Call[] = [];
  const dialogs: string[] = [];
  let answer: (value: { canceled: boolean; filePath?: string }) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const saves = sessionAttachmentSaves({
    host: {
      async callBusiness(method: string, input: any, signal: AbortSignal) {
        calls.push({ method, input, aborted: signal.aborted });
        if (method === "sessionAttachments/prepare") return prepare;
        if (method === "sessionAttachments/write") return { status: "saved" };
      },
      documentSignal: () => document.signal,
      workbenchIdentity: () => {
        if (revoked) throw new Error("Task action requires the current workbench document");
        return identity;
      },
    } as never,
    showSaveDialog(contents, defaultPath) {
      expect(contents).toBe(sender);
      dialogs.push(defaultPath);
      return new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      });
    },
  });
  const event = { sender, senderFrame: {} } as never;
  return {
    saves,
    event,
    calls,
    dialogs,
    answer: (value: { canceled: boolean; filePath?: string }) => answer(value),
    fail: (error: Error) => fail(error),
    navigate() {
      document.abort();
      document = new AbortController();
      identity = { ...identity, frameToken: "f2", frameGeneration: identity.frameGeneration + 1 };
    },
    revoke: () => void (revoked = true),
    methods: () => calls.map((call) => call.method),
  };
}
const address = { hostId: "h", sessionId: "s", turnId: "t", itemId: "i", attachmentId: "a" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("选定路径只留在 Main：渲染端拿到票据，确认后由 Host 写到所选路径", async () => {
  const h = harness();
  const pick = h.saves.pick(h.event, address);
  await tick();
  expect(h.dialogs).toEqual(["安全名.txt"]);
  expect(h.calls[0]!.input).toEqual({ caller: expect.any(Object), address });
  h.answer({ canceled: false, filePath: "/隔离/所选.txt" });
  const picked = await pick;
  expect(picked).toEqual({ status: "picked", ticket: "t1" });
  expect(JSON.stringify(picked)).not.toContain("所选");
  expect(await h.saves.commit(h.event, "t1")).toEqual({ status: "saved" });
  expect(h.calls[1]).toEqual({
    method: "sessionAttachments/write",
    input: { caller: h.calls[0]!.input.caller, ticket: "t1", filePath: "/隔离/所选.txt" },
    aborted: false,
  });
  // 票据一次性。
  expect(await h.saves.commit(h.event, "t1")).toEqual({ status: "denied" });
  expect(h.methods()).toEqual(["sessionAttachments/prepare", "sessionAttachments/write"]);
});

test("Host 拒绝时不弹对话框；取消或对话框失败时释放票据且不写", async () => {
  const refused = harness({ status: "denied" });
  expect(await refused.saves.pick(refused.event, address)).toEqual({ status: "denied" });
  expect(refused.dialogs).toEqual([]);

  const cancelled = harness();
  const pick = cancelled.saves.pick(cancelled.event, address);
  await tick();
  cancelled.answer({ canceled: true });
  expect(await pick).toEqual({ status: "cancelled" });
  await tick();
  expect(cancelled.methods()).toEqual(["sessionAttachments/prepare", "sessionAttachments/release"]);
  expect(await cancelled.saves.commit(cancelled.event, "t1")).toEqual({ status: "denied" });

  const failed = harness();
  const broken = failed.saves.pick(failed.event, address).catch((error: unknown) => error);
  await tick();
  failed.fail(new Error("dialog failed"));
  expect(await broken).toBeInstanceOf(Error);
  await tick();
  expect(failed.methods()).toEqual(["sessionAttachments/prepare", "sessionAttachments/release"]);
});

test("对话框返回前文档换代或撤权：释放票据、不提示、不写", async () => {
  for (const change of ["navigate", "revoke"] as const) {
    const h = harness();
    const pick = h.saves.pick(h.event, address);
    await tick();
    h[change]();
    h.answer({ canceled: false, filePath: "/隔离/过期.txt" });
    expect(await pick).toEqual({ status: "denied" });
    await tick();
    expect(h.methods()).toEqual(["sessionAttachments/prepare", "sessionAttachments/release"]);
  }
});

test("选好后文档换代：自动释放，新文档不能用旧票据；撤销只认本文档", async () => {
  const h = harness();
  const pick = h.saves.pick(h.event, address);
  await tick();
  h.answer({ canceled: false, filePath: "/隔离/a.txt" });
  expect(await pick).toEqual({ status: "picked", ticket: "t1" });
  h.navigate();
  await tick();
  expect(h.methods()).toEqual(["sessionAttachments/prepare", "sessionAttachments/release"]);
  expect(await h.saves.commit(h.event, "t1")).toEqual({ status: "denied" });

  const other = harness();
  const second = other.saves.pick(other.event, address);
  await tick();
  other.answer({ canceled: false, filePath: "/隔离/b.txt" });
  await second;
  await other.saves.release(other.event, "t1");
  await other.saves.release(other.event, "t1");
  await tick();
  expect(other.methods()).toEqual(["sessionAttachments/prepare", "sessionAttachments/release"]);
  expect(await other.saves.commit(other.event, "t1")).toEqual({ status: "denied" });
  expect(await other.saves.commit(other.event, 42)).toEqual({ status: "denied" });
});
