import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { done, fixture, project, user, type Frame } from "../../scripts/session-items-fixture";
import { DesktopHostClient } from "../preload/desktop-host-client";
import { memorySessionInputAttempts } from "../preload/session-input-attempts";
import { desktopSessionAttachmentMethod } from "../shared/session-transport";
import { useWorkbenchFeed } from "./app/useWorkbenchFeed";
import { installDesktopSessions } from "./session-connection";
import { ensureMiniDom, flushMicrotasks } from "./test-utils/renderHook";
import { ToastProvider } from "./ui/ToastProvider";

// The Host hello the shared fixture already derives from the v3 contract.
const sessionHello = await (async () => {
  const { handlers, client } = await fixture([]);
  client.dispose();
  return handlers.initialize!;
})();

// Keep the real ChatView even when another file installs a module mock.
// @ts-expect-error Bun supports query-suffixed TypeScript module imports.
const { ChatView } = await import("./ChatView.tsx?history-attachment-test");

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const hex = (n: number) => n.toString(16).padStart(16, "0");
function file(n: number, name: string, mime: string, size: number) {
  return {
    attachmentId: `att_${hex(n)}_${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
    leaf: hex(n) + "-private-leaf",
    sha256: hex(n) + "e".repeat(48),
    name,
    size,
    mime,
  };
}
type File = ReturnType<typeof file>;
// Two Sessions each show a same-named PNG with different bytes.
const A = new Uint8Array([137, 80, 78, 71, 1, 1, 1]);
const B = new Uint8Array([137, 80, 78, 71, 2, 2, 2, 2]);
const C = new Uint8Array([137, 80, 78, 71, 3]);
const TEXT = new TextEncoder().encode("纯文本附件");
const M = 1024 * 1024;
const files = {
  a: file(1, "同名.png", "image/png", A.length),
  b: file(2, "同名.png", "image/png", B.length),
  c: file(3, "另一张.png", "image/png", C.length),
  text: file(4, "说明.txt", "text/plain", TEXT.length),
  svg: file(5, "图.svg", "image/svg+xml", 4),
  ten: file(6, "十兆.bin", "application/octet-stream", 10 * M),
  tenPlus: file(7, "十兆加一.bin", "application/octet-stream", 10 * M + 1),
  max: file(8, "二十兆.bin", "application/octet-stream", 20 * M),
  bare: file(10, "README", "application/octet-stream", 3),
};
const bytes = new Map<string, Uint8Array>([
  [files.a.attachmentId, A],
  [files.b.attachmentId, B],
  [files.c.attachmentId, C],
  [files.text.attachmentId, TEXT],
  [files.svg.attachmentId, new TextEncoder().encode("<svg")],
]);
function frames(list: File[]): Frame[] {
  return [
    { ...user("模型侧正文"), historyAttachments: { text: "展示正文", files: list } },
    done("好的"),
  ];
}
const sessions: Record<string, Frame[]> = {
  "s-a": frames([files.a, files.c]),
  "s-b": frames([files.b]),
  "s-files": frames([files.text, files.svg, files.ten, files.tenPlus, files.max, files.bare]),
};
const toBase64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const dataUrl = (mime: string, value: Uint8Array) => `data:${mime};base64,${toBase64(value)}`;

type Req = { id?: number; method: string; params: Record<string, any> };
const pause = Symbol();
function host(read?: (req: Req) => unknown) {
  const reads: Req[] = [];
  let index = 0;
  const serve = (port: MessagePort) => {
    port.onmessage = ({ data: req }: MessageEvent<Req>) => {
      if (req.id === undefined) return;
      const send = (result: unknown) => port.postMessage({ jsonrpc: "2.0", id: req.id, result });
      const p = req.params;
      switch (req.method) {
        case "initialize":
          return send(
            p.protocolVersions
              ? {
                  protocolVersion: "2.0",
                  host: { kind: "electron", version: "test" },
                  methods: ["links/listLocalProviders", desktopSessionAttachmentMethod],
                }
              : sessionHello(p),
          );
        case "session-v2/sessions/open":
          return send(project(sessions[p.sessionId]!, p.sessionId).open);
        case "session-v2/sessions/subscribe":
          return send({ subscriptionId: "sub" + ++index, epoch: "e", watermark: 2 });
        case "session-v2/sessions/changes":
          return send({
            turns: [],
            items: [],
            removed: [],
            next: p.since,
            more: false,
            reset: false,
          });
        case desktopSessionAttachmentMethod: {
          reads.push(req);
          const result = read?.(req) ?? {
            status: "ok",
            name: [...Object.values(files)].find((f) => f.attachmentId === p.attachmentId)!.name,
            mime: [...Object.values(files)].find((f) => f.attachmentId === p.attachmentId)!.mime,
            bytes: bytes.get(p.attachmentId),
          };
          if (result !== pause) send(result);
          return;
        }
        default:
          return send({});
      }
    };
  };
  return { reads, serve };
}

function all(node: any): any[] {
  return [node, ...Array.from(node?.childNodes ?? []).flatMap(all)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function text(node: any): string {
  return node.childNodes?.length
    ? Array.from(node.childNodes).map(text).join("")
    : (node.nodeValue ?? node.textContent ?? "");
}
const settle = async () => {
  await flushMicrotasks();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushMicrotasks();
};
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  expect(predicate()).toBe(true);
}

type Held<T> = { value: T; resolve(result: unknown): void; reject(error: Error): void };
// 模拟 preload 的窄保存桥：路径由 Main 原生对话框持有，渲染端只见票据。
function saveBridge(pick?: (address: unknown) => unknown, commit?: (ticket: string) => unknown) {
  const picks: Held<Record<string, unknown>>[] = [];
  const commits: Held<string>[] = [];
  const released: string[] = [];
  const hold = <T,>(list: Held<T>[], value: T, answer: unknown) =>
    new Promise<any>((resolve, reject) => {
      list.push({ value, resolve, reject });
      if (answer instanceof Error) reject(answer);
      else if (answer !== pause) resolve(answer);
    });
  return {
    picks,
    commits,
    released,
    bridge: {
      pick: (address: Record<string, unknown>) =>
        hold(
          picks,
          address,
          pick ? pick(address) : { status: "picked", ticket: "t" + (picks.length + 1) },
        ),
      commit: (ticket: string) =>
        hold(commits, ticket, commit ? commit(ticket) : { status: "saved" }),
      release: async (ticket: string) => void released.push(ticket),
    },
  };
}

async function mount(
  read?: (req: Req) => unknown,
  save: ReturnType<typeof saveBridge> = saveBridge(),
) {
  ensureMiniDom();
  const storage = new Map<string, string>();
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  const desktop = new DesktopHostClient(2500, undefined, memorySessionInputAttempts());
  const fake = host(read);
  let channel = new MessageChannel();
  fake.serve(channel.port2);
  await desktop.attach(channel.port1, 1);
  const bridge = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      sessionV3: desktop.sessionV3,
      sttAvailable: async () => ({ available: false }),
      sessionAttachmentSave: save.bridge,
    },
  });
  const owner = installDesktopSessions(
    desktop.sessionV3,
    Object.assign(new EventTarget(), { hidden: false }),
  );
  await owner.ready();
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | undefined = createRoot(container);
  let select!: (id: string) => void;
  function Workbench() {
    const [sessionId, setSession] = React.useState("s-a");
    select = setSession;
    const feed = useWorkbenchFeed({
      bucket: "p::" + sessionId,
      sessionId,
      projectId: "p",
      pending: false,
      setBusyForKey: () => {},
      queuedInputs: {},
      setQueuedInputs: () => {},
      steeredIdsRef: { current: new Set() },
      injectedSteerIdsRef: { current: new Set() },
      dispatchMain: () => {},
    });
    const none = () => undefined;
    return (
      <ToastProvider>
        <ChatView
          sessionFeed={feed.render?.()}
          messages={[]}
          sendBucket={"p::" + sessionId}
          engineSessionId={sessionId}
          onSend={none}
          onStop={none}
          busy={false}
          activeProjectId="p"
          permissionMode="plan"
          onPermissionChange={none}
          goalEnabled={false}
          onGoalToggle={none}
          modelOptions={[]}
          activeModelKey={null}
          onModelChange={none}
          contextTokens={0}
          projects={[]}
          onSelectProject={none}
          onAddProject={none}
          configurationTarget={{ sessionId }}
          configurationAvailable={false}
          conversationRoot={null}
          conversationRootId={null}
          draft=""
          onDraftChange={none}
          attachments={[]}
          onAttachmentsChange={none}
        />
      </ToastProvider>
    );
  }
  await act(async () => {
    root!.render(<Workbench />);
    await settle();
  });
  const unmount = async () => {
    if (!root) return;
    const r = root;
    root = undefined;
    await act(async () => {
      r.unmount();
      await settle();
    });
  };
  cleanup.push(async () => {
    await unmount();
    document.body.removeChild(container);
    owner.dispose();
    desktop.disconnect("unavailable");
    channel.port2.close();
    if (bridge) Object.defineProperty(window, "codeshell", bridge);
    if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const client = owner.client;
  const buttons = (name: string) =>
    all(container).filter((n) => n.nodeName === "BUTTON" && text(n).includes(name));
  const dialog = () =>
    all(document.body).find((n) => n.nodeName === "DIV" && n.getAttribute?.("role") === "dialog");
  const image = () =>
    all(dialog() ?? {})
      .find((n) => n.nodeName === "IMG")
      ?.getAttribute("src");
  return {
    client,
    reads: fake.reads,
    save,
    container,
    dialog,
    image,
    unmount,
    ready: (id: string) =>
      until(
        () =>
          client.current?.state.session?.sessionId === id &&
          buttons("同名.png").length + buttons("说明.txt").length > 0,
      ),
    async select(id: string) {
      await act(async () => {
        select(id);
        await settle();
      });
    },
    async click(name: string, index = 0) {
      const node = buttons(name)[index];
      if (!node) throw Error("没有可打开的 " + name + "：" + text(container));
      await act(async () => {
        props(node).onClick({ currentTarget: node, stopPropagation() {} });
        await settle();
      });
    },
    async escape() {
      await act(async () => {
        const event = new Event("keydown", { cancelable: true });
        Object.assign(event, { key: "Escape" });
        document.dispatchEvent(event);
        await settle();
      });
      await act(settle);
    },
    async reconnect() {
      await act(async () => {
        desktop.disconnect("reconnecting");
        channel.port2.close();
        channel = new MessageChannel();
        fake.serve(channel.port2);
        await desktop.attach(channel.port1, 2);
        await owner.ready();
        await settle();
      });
    },
    async revoke(sessionId: string) {
      await act(async () => {
        channel.port2.postMessage({
          jsonrpc: "2.0",
          method: "session-v2/accessRevoked",
          params: { sessionId },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        await settle();
      });
    },
    toast: () => text(document.body),
    count: (message: string) => text(document.body).split(message).length - 1,
    opening: () =>
      all(container).some((n) => n.getAttribute?.("data-attachment-opening") === "true"),
    async settleSave(entry: { resolve(result: unknown): void }, result: unknown) {
      await act(async () => {
        entry.resolve(result);
        await new Promise((resolve) => setTimeout(resolve, 5));
        await settle();
      });
    },
    reply(req: Req, result: unknown) {
      return act(async () => {
        channel.port2.postMessage({ jsonrpc: "2.0", id: req.id, result });
        await new Promise((resolve) => setTimeout(resolve, 5));
        await settle();
      });
    },
  };
}
const okReply = (f: File, value: Uint8Array) => ({
  status: "ok",
  name: f.name,
  mime: f.mime,
  bytes: value,
});

test("工作台首屏不读原件；点开同名异图按会话显示各自原图，Escape 关闭", async () => {
  const w = await mount();
  await w.ready("s-a");
  expect(w.reads).toHaveLength(0);
  expect(text(w.container)).toContain("展示正文");
  expect(text(w.container)).not.toContain("模型侧正文");
  await w.click("同名.png");
  await until(() => !!w.dialog());
  expect(w.image()).toBe(dataUrl("image/png", A));
  expect(w.reads.map((r) => r.params)).toEqual([
    {
      hostId: "host",
      sessionId: "s-a",
      turnId: "run",
      itemId: "request",
      attachmentId: files.a.attachmentId,
    },
  ]);
  await w.escape();
  expect(w.dialog()).toBeUndefined();
  await w.select("s-b");
  await w.ready("s-b");
  await w.click("同名.png");
  await until(() => !!w.dialog());
  expect(w.image()).toBe(dataUrl("image/png", B));
  await w.escape();
  await w.select("s-a");
  await w.ready("s-a");
  await w.click("同名.png");
  await until(() => !!w.dialog());
  expect(w.image()).toBe(dataUrl("image/png", A));
  expect(w.reads).toHaveLength(3);
  expect(JSON.stringify(w.reads)).not.toContain(files.a.leaf);
  expect(JSON.stringify(w.reads)).not.toContain(files.a.sha256);
});

test("后发先至只显示最后一次点击；切换会话、重开同会话后迟到的原件被丢弃", async () => {
  const w = await mount(() => pause);
  await w.ready("s-a");
  await w.click("同名.png");
  await w.click("另一张.png");
  await until(() => w.reads.length === 2);
  await w.reply(w.reads[1], okReply(files.c, C));
  await w.reply(w.reads[0], okReply(files.a, A));
  await until(() => !!w.dialog());
  expect(w.image()).toBe(dataUrl("image/png", C));
  await w.escape();
  await w.click("同名.png");
  await until(() => w.reads.length === 3);
  await w.select("s-b");
  await w.ready("s-b");
  await w.reply(w.reads[2], okReply(files.a, A));
  expect(w.dialog()).toBeUndefined();
  await w.click("同名.png");
  await until(() => w.reads.length === 4);
  await w.select("s-a");
  await w.ready("s-a");
  await w.select("s-b");
  await w.ready("s-b");
  await w.reply(w.reads[3], okReply(files.b, B));
  expect(w.dialog()).toBeUndefined();
});

test("断线重连、撤权和卸载后不展示旧内容；撤权会关闭已打开的预览", async () => {
  let hold = true;
  const w = await mount(() => (hold ? pause : undefined));
  await w.ready("s-a");
  await w.click("同名.png");
  await until(() => w.reads.length === 1);
  await w.reconnect();
  await w.ready("s-a");
  await w.reply(w.reads[0], okReply(files.a, A));
  expect(w.dialog()).toBeUndefined();
  await w.click("同名.png");
  await until(() => w.reads.length === 2);
  await w.revoke("s-a");
  await w.reply(w.reads[1], okReply(files.a, A));
  expect(w.dialog()).toBeUndefined();
  expect(w.image()).toBeUndefined();

  const v = await mount(() => (hold ? pause : undefined));
  await v.ready("s-a");
  hold = false;
  await v.click("同名.png");
  await until(() => !!v.dialog());
  await v.revoke("s-a");
  await until(() => !v.dialog());
  hold = true;

  const u = await mount(() => pause);
  await u.ready("s-a");
  await u.click("同名.png");
  await until(() => u.reads.length === 1);
  await u.unmount();
  await u.reply(u.reads[0], okReply(files.a, A));
  expect(u.dialog()).toBeUndefined();
});

test("缺失、拒绝、调用失败和错配回包都只提示，不打开预览", async () => {
  const replies: unknown[] = [
    { status: "missing" },
    { status: "denied" },
    { status: "unavailable" },
    { ...okReply(files.a, B) },
    { ...okReply(files.a, A), name: "别的.png" },
  ];
  let next = 0;
  const w = await mount(() => replies[next++]);
  await w.ready("s-a");
  for (const expected of [
    "附件已不可用",
    "无权读取此附件",
    "附件暂时无法读取",
    "附件暂时无法读取",
    "附件暂时无法读取",
  ]) {
    const before = w.toast().split(expected).length;
    await w.click("同名.png");
    await until(() => w.toast().split(expected).length > before);
    expect(w.dialog()).toBeUndefined();
  }
  expect(w.reads).toHaveLength(5);
});

const address = (f: File) => ({
  hostId: "host",
  sessionId: "s-files",
  turnId: "run",
  itemId: "request",
  attachmentId: f.attachmentId,
});

// 20 MiB+1 的记录过不了历史附件校验；磁盘原件变大由 Host 拒绝（见 Host 侧测试）。
test("非图片与 SVG 只走窄保存通路，不经渲染端读字节；10 MiB、10 MiB+1、20 MiB 可存", async () => {
  const w = await mount();
  await w.select("s-files");
  await w.ready("s-files");
  expect(w.reads).toHaveLength(0);
  const saved = [files.text, files.svg, files.bare, files.ten, files.tenPlus, files.max];
  for (const [index, f] of saved.entries()) {
    await w.click(f.name);
    // 成功提示会自动消失，按提交次数与提示同时出现来确认。
    await until(() => w.save.commits.length === index + 1 && w.count("附件已保存") > 0);
    await until(() => !w.opening());
    expect(w.save.picks[index]!.value).toEqual(address(f));
    expect(w.save.commits[index]!.value).toBe("t" + (index + 1));
    expect(w.dialog()).toBeUndefined();
  }
  // 原件字节只由 Host 写到 Main 所选路径，渲染端既不读取也不生成 data URL。
  expect(w.reads).toHaveLength(0);
  expect(w.save.released).toEqual([]);
});

test("另存为取消不提示；拒绝、写入失败和调用异常按结果提示", async () => {
  const picks: unknown[] = [
    { status: "cancelled" },
    { status: "denied" },
    { status: "missing" },
    new Error("ipc"),
    { status: "picked", ticket: "t-write" },
  ];
  let next = 0;
  const w = await mount(
    undefined,
    saveBridge(
      () => picks[next++],
      () => ({ status: "unavailable" }),
    ),
  );
  await w.select("s-files");
  await w.ready("s-files");
  await w.click("说明.txt");
  await until(() => w.save.picks.length === 1 && !w.opening());
  expect(w.save.commits).toHaveLength(0);
  for (const [expected, count] of [
    ["无权读取此附件", 1],
    ["附件已不可用", 1],
    ["附件暂时无法读取", 1],
    ["附件暂时无法读取", 2],
  ] as const) {
    await w.click("说明.txt");
    await until(() => w.count(expected) === count);
  }
  expect(w.save.commits.map((c) => c.value)).toEqual(["t-write"]);
  expect(w.count("附件已保存")).toBe(0);
  expect(w.reads).toHaveLength(0);
});

test("对话框返回后点击已过期：切换、重开、重连、撤权、卸载、后发先至都释放票据，不写不提示", async () => {
  for (const change of ["switch", "reopen", "reconnect", "revoke", "unmount", "newer"] as const) {
    const save = saveBridge(
      (a) =>
        (a as { attachmentId: string }).attachmentId === files.text.attachmentId
          ? pause
          : { status: "picked", ticket: "t-newer" },
      () => pause,
    );
    const w = await mount(undefined, save);
    await w.select("s-files");
    await w.ready("s-files");
    await w.click("说明.txt");
    await until(() => save.picks.length === 1);
    if (change === "switch") await w.select("s-a");
    if (change === "reopen") {
      await w.select("s-a");
      await w.ready("s-a");
      await w.select("s-files");
      await w.ready("s-files");
    }
    if (change === "reconnect") {
      await w.reconnect();
      await w.ready("s-files");
    }
    if (change === "revoke") await w.revoke("s-files");
    if (change === "unmount") await w.unmount();
    if (change === "newer") {
      await w.click("README");
      await until(() => save.commits.length === 1);
      expect(w.opening()).toBe(true);
    }
    await w.settleSave(save.picks[0]!, { status: "picked", ticket: "t-stale" });
    await until(() => save.released.includes("t-stale"));
    // 旧票据从不提交；较新的点击仍在进行，状态不被旧结果清掉。
    expect(save.commits.map((c) => c.value)).not.toContain("t-stale");
    if (change === "newer") {
      expect(w.opening()).toBe(true);
      await w.settleSave(save.commits[0]!, { status: "saved" });
      await until(() => w.count("附件已保存") === 1);
    } else expect(w.count("附件已保存")).toBe(0);
    expect(w.reads).toHaveLength(0);
  }
});

test("确认写入后才过期的点击不再提示结果", async () => {
  for (const change of ["switch", "revoke", "unmount"] as const) {
    const save = saveBridge(undefined, () => pause);
    const w = await mount(undefined, save);
    await w.select("s-files");
    await w.ready("s-files");
    await w.click("说明.txt");
    await until(() => save.commits.length === 1);
    if (change === "switch") await w.select("s-a");
    if (change === "revoke") await w.revoke("s-files");
    if (change === "unmount") await w.unmount();
    await w.settleSave(save.commits[0]!, { status: "saved" });
    expect(w.count("附件已保存")).toBe(0);
    expect(w.count("附件暂时无法读取")).toBe(0);
  }
});

test("靠近屏幕的图片显示缩略图：先不读，逐张读取，点开仍是原图；读不到就留文件名", async () => {
  const seen: { node: unknown; hit(): void }[] = [];
  const canvas = { width: 0, height: 0 };
  const globals = globalThis as Record<string, any>;
  const saved = ["IntersectionObserver", "createImageBitmap"].map((k) => [k, globals[k]] as const);
  globals.IntersectionObserver = class {
    constructor(private notify: (entries: unknown[]) => void) {}
    observe(node: unknown) {
      seen.push({ node, hit: () => this.notify([{ isIntersecting: true }]) });
    }
    disconnect() {}
  };
  globals.createImageBitmap = async () => ({ width: 2000, height: 1000, close() {} });
  const create = document.createElement;
  document.createElement = function (this: Document, tag: string, ...rest: []) {
    if (tag !== "canvas") return create.call(this, tag, ...rest);
    return Object.assign(canvas, {
      getContext: () => ({ drawImage() {} }),
      toDataURL: () => "data:image/webp;base64,c21hbGw=",
    });
  } as never;
  cleanup.push(() => {
    document.createElement = create;
    for (const [k, v] of saved)
      if (v) globals[k] = v;
      else Reflect.deleteProperty(globals, k);
  });
  const w = await mount(() => pause);
  const thumbs = () =>
    all(w.container).filter((n) => n.nodeName === "IMG" && n.getAttribute("src")?.includes("webp"));
  const tiles = () => all(w.container).filter((n) => n.getAttribute?.("data-attachment-tile"));
  await until(() => tiles().length === 2 && seen.length >= 2);
  expect(w.reads).toHaveLength(0);
  await act(async () => {
    for (const row of seen.slice(-2)) row.hit();
    await settle();
  });
  // The second original waits for the first.
  await until(() => w.reads.length === 1);
  await w.reply(w.reads[0]!, okReply(files.a, A));
  await until(() => thumbs().length === 1 && w.reads.length === 2);
  expect(canvas).toMatchObject({ width: 448, height: 224 });
  await w.reply(w.reads[1]!, { status: "missing" });
  await until(() => tiles().length === 1);
  expect(text(w.container)).toContain("另一张.png");
  expect(w.dialog()).toBeUndefined();
  const button = all(w.container).find(
    (n) => n.nodeName === "BUTTON" && n.getAttribute("aria-label")?.includes("同名.png"),
  );
  await act(async () => {
    props(button).onClick({ currentTarget: button, stopPropagation() {} });
    await settle();
  });
  await until(() => w.reads.length === 3);
  await w.reply(w.reads[2]!, okReply(files.a, A));
  await until(() => !!w.dialog());
  expect(w.image()).toBe(dataUrl("image/png", A));
  // A revoked Session keeps neither the original nor its small copy.
  await w.revoke("s-a");
  await until(() => !w.dialog() && thumbs().length === 0);
});
