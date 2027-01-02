import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mobilePrepareInputAttachments,
  unassignedSessionProject,
} from "@cjhyy/code-shell-core/session-v2";
import { act } from "react";
import { MobileMessageDraft, moveUnusedWorkDraft } from "../../../../apps/mobile/src/message-draft";
import { saveUILanguage, setRuntimeUILanguage } from "../lib/uiLanguage";
import { translate } from "../i18n/translate.js";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteApp } from "./useRemoteApp";
import { useRemoteGoalControls } from "./useRemoteGoalControls";
import { useDesktopController } from "../../app/DesktopApp.js";
import {
  V3Host,
  v3HostId,
  v3Opened,
  v3ProjectId,
  v3Error,
  v3Revoked,
  v3Row,
  type V3Frame,
  type V3Payload,
} from "../test-utils/sessionV3Host";
import { botOwnRequests } from "../lib/botChats";
import { getApiWorkspace } from "../../app/api-context.js";

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  message(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

let visibilityState = "visible";
let restoreBrowserGlobals: (() => void) | undefined;

function defineTestProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
): () => void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  };
}

function setupBrowser(): void {
  ensureMiniDom();
  restoreBrowserGlobals?.();
  FakeWebSocket.instances = [];
  const storage = new MemoryStorage();
  storage.setItem("cs.deviceId", "device-1");
  storage.setItem("cs.deviceSecret", "secret-1");
  storage.setItem("cs.deviceName", "Phone");

  const restores = [
    defineTestProperty(globalThis, "localStorage", { value: storage, writable: true }),
    defineTestProperty(globalThis, "WebSocket", { value: FakeWebSocket, writable: true }),
    defineTestProperty(window, "location", {
      value: { origin: "http://127.0.0.1:3000", search: "", pathname: "/mobile" },
      writable: true,
    }),
    defineTestProperty(window, "history", { value: { replaceState() {} }, writable: true }),
    defineTestProperty(document, "visibilityState", { get: () => visibilityState }),
  ];
  restoreBrowserGlobals = () => {
    for (const restore of restores.reverse()) restore();
  };
}

afterEach(() => {
  restoreBrowserGlobals?.();
  restoreBrowserGlobals = undefined;
  FakeWebSocket.instances = [];
  visibilityState = "visible";
});

test.each([false, true])("the phone shows the first authorized project without waiting for the last (push=%s)", async (push) => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp({ externalCliSessions: false }));
  const ws = FakeWebSocket.instances[0]!;
  const host = new V3Host(ws, push);
  const list = "session-v2/sessions/list";
  const answer = host.answers[list]!;
  host.projects.push({ projectId: "slow", name: "Slow" });
  host.rows = [v3Row("first"), v3Row("second", { projectId: "slow", lastActivityAt: 20 })];
  host.answers[list] = (params, frame) =>
    params.projectId === "slow" ? undefined : answer(params, frame);
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  try {
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      await settle();
    });
    expect(hook.result.current.loading.sessions).toBe(true);
    await act(() => host.drain(settle));
    expect(host.pending(list)).toHaveLength(1);
    expect(hook.result.current.sessions.map((s) => s.id)).toEqual(["first"]);
    expect(hook.result.current.loading.sessions).toBe(true);
    host.answers[list] = answer;
    await act(() => host.drain(settle));
    expect(hook.result.current.sessions.map((s) => s.id)).toEqual(["second", "first"]);
    expect(hook.result.current.loading.sessions).toBe(false);
    expect(host.reads(list)).toHaveLength(2);
  } finally {
    await hook.unmount();
  }
});

test("the phone lists CodeShell sessions across providers and ignores standalone CLI rooms", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp({ externalCliSessions: false }));
  const ws = FakeWebSocket.instances[0]!;
  const host = new V3Host(ws);
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const sent = () => ws.sent.map((line) => JSON.parse(line));
  const providers = ["claude-code", "codex"] as const;
  host.rows = providers.map((runtime) => v3Row(`owned-${runtime}`, { runtime, root: "/repo" }));
  try {
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "Project" }] });
      await host.drain(settle);
    });
    await act(async () => {
      ws.message({
        type: "ccRoom.listSessions.ok",
        cwd: "/repo",
        kind: "claude-code",
        sessions: [{ sessionId: "standalone" }],
      });
      ws.message({
        type: "room.list.ok",
        rooms: [{ id: "room", sessionId: "standalone", open: true, pendingApprovalIds: ["a"] }],
      });
      ws.message({ type: "room.error", message: "CLI failed" });
      hook.result.current.loadAllCcSessions?.();
      hook.result.current.openCcSession("standalone", "/repo", "default", "codex");
      for (const runtime of providers)
        expect(hook.result.current.selectSession(`owned-${runtime}`)).toBe(true);
      await host.drain(settle);
    });
    // Every registered work Session is listed from the v3 directory, whatever runs it.
    expect(hook.result.current.sessions.map(({ id, provider }) => ({ id, provider }))).toEqual(
      providers.map((provider) => ({ id: `owned-${provider}`, provider })),
    );
    expect(hook.result.current.ccSessions).toEqual([]);
    expect(hook.result.current.roomAttention).toEqual([]);
    expect(hook.result.current.notice).not.toBe("CLI failed");
    expect(hook.result.current.projects[0]?.name).toBe("Project");
    expect(host.reads("session-v2/sessions/open").map((frame) => frame.params.sessionId)).toEqual(
      providers.map((runtime) => `owned-${runtime}`),
    );
    // Only the last open binds the viewer.
    expect(sent().filter((e) => e.type === "session.list")).toEqual([]);
    expect(sent().filter((e) => e.type === "session.select")).toEqual([
      { type: "session.select", sessionId: "owned-codex" },
    ]);
    expect(sent().filter((e) => e.type === "room.list" || e.type.startsWith("ccRoom."))).toEqual(
      [],
    );
  } finally {
    await hook.unmount();
  }
});

describe("useRemoteApp session switching recovery", () => {
  async function connected(journal = false) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", ...(journal ? { capabilities: { outputJournal: 1 } } : {}) });
      await flushMicrotasks();
    });
    return { hook, ws, sent: () => ws.sent.map((line) => JSON.parse(line)) };
  }

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const openMethod = "session-v2/sessions/open";
  /** A ready Session v3 Host that lists "work". */
  async function workHost(options: Parameters<typeof useRemoteApp>[0] = {}, capabilities = {}) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp(options));
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("work")];
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
        capabilities,
      });
      await host.drain(settle);
    });
    return { hook, ws, host, sent: () => ws.sent.map((line) => JSON.parse(line)) };
  }

  test("phone writer recovery stays bound to the open work Session and never submits input", async () => {
    const { hook, host } = await workHost();
    const method = "session-v2/sessions/resolveWriter";
    const row = v3Row("work", { runtime: "codex" });
    let occupied = true;
    const locked = { ...row, link: "occupied" };
    host.rows = [locked];
    host.answers[openMethod] = () => v3Opened(occupied ? locked : row);
    host.answers[method] = ({ action }) => {
      if (action === "fork") {
        host.rows = [locked, v3Row("branch", { runtime: "codex" })];
        host.directoryVersion++;
      }
      return { result: {
        hostId: v3HostId, sessionId: "work",
        outcome: action === "fork" ? { kind: "forked", sessionId: "branch" }
          : { kind: occupied ? "occupied" : "available" },
      } };
    };
    try {
      await act(async () => {
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      const action = async (kind: "fork" | "retry") => {
        let reply;
        await act(async () => {
          const pending = hook.result.current.workSessionRead.writer!.resolve(kind);
          await host.drain(settle);
          reply = await pending;
        });
        return reply;
      };
      expect(await action("retry")).toEqual({ kind: "occupied" });
      expect(await action("fork")).toEqual({ kind: "forked", sessionId: "branch" });
      expect(hook.result.current.activeSessionId).toBe("work");
      occupied = false;
      host.rows[0] = row;
      expect(await action("retry")).toEqual({ kind: "available" });
      expect(hook.result.current.workSessionRead.writer).toBeUndefined();
      expect(host.reads("session-v2/sessions/submitInput")).toHaveLength(0);
      expect(host.reads(method)).toHaveLength(3);
    } finally {
      await hook.unmount();
    }
  });

  test.each([true, false])("a missed idle push never duplicates a phone submit (Host dispatch=%s)", async hostDispatch => {
    setupBrowser();
    const timers = new Map<ReturnType<typeof setInterval>, () => void>();
    const interval = globalThis.setInterval;
    const cancel = globalThis.clearInterval;
    const restoreInterval = defineTestProperty(globalThis, "setInterval", {
      value: (callback: () => void, ms: number) => {
        const timer = interval(callback, ms);
        if (ms === 3000) timers.set(timer, callback);
        return timer;
      },
    });
    const restoreCancel = defineTestProperty(globalThis, "clearInterval", {
      value: (timer: ReturnType<typeof setInterval>) => {
        timers.delete(timer);
        cancel(timer);
      },
    });
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws, true);
    host.rows = [v3Row("work")];
    const queue = "session-v2/sessions/queue";
    const submit = "session-v2/sessions/submitInput";
    let busy = true;
    let version = 1;
    const items: Record<string, unknown>[] = [];
    host.answers[queue] = ({ action }) => {
      if (action.kind === "claim" && busy) return v3Error(-32012, "Busy");
      if (action.kind !== "read") version++;
      if (action.kind === "enqueue")
        items.push({ ...action.item, createdAt: version, mine: true, status: "queued" });
      if (action.kind === "claim") items[0]!.status = "unconfirmed";
      if (action.kind === "resolve") items.shift();
      return {
        result: {
          sessionId: "work",
          hostId: v3HostId,
          generation: "work-v1",
          version,
          paused: false,
          ...(hostDispatch && { dispatchInfo: 1, hostDispatch: items.length ? true : undefined }),
          items: items.map((item) => ({ ...item })),
          ...(action.kind === "claim" && { token: "owned-" + version }),
        },
      };
    };
    host.answers[submit] = (params) => {
      busy = true;
      return {
        result: {
          receipt: { ...V3Host.scope(params), status: "accepted", turnId: "turn-" + version },
        },
      };
    };
    const tick = async () => {
      await act(async () => {
        for (const callback of [...timers.values()]) callback();
        await host.drain(settle);
      });
      await act(async () => {
        await host.drain(settle);
      });
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1" },
          sessionReadHostId: v3HostId,
          capabilities: {},
        });
        await host.drain(settle);
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      await act(async () => {
        host.notify("session-v2/session/status", {
          subscriptionId: "body",
          n: 1,
          status: {
            sessionId: "work",
            runState: "running",
            pending: { questions: [], approvals: [] },
          },
        });
        host.notify("session-v2/synchronized", { subscriptionId: "body", n: 2, watermark: 0 });
        await host.drain(settle);
      });
      for (const text of ["first", "second"])
        await act(async () => {
          const sent = hook.result.current.sendChat({ text, attachments: [] });
          await host.drain(settle);
          expect(await sent).toBe(true);
        });
      const ids = items.map((item) => item.inputId);
      expect(ids).toHaveLength(2);
      await tick();
      expect(host.reads(submit)).toHaveLength(0);
      // Only the Host saw the previous run end. It checks each claim.
      busy = false;
      visibilityState = "hidden";
      await tick();
      expect(host.reads(submit)).toHaveLength(0);
      visibilityState = "visible";
      await tick();
      await tick();
      if (hostDispatch) {
        expect(hook.result.current.turnQueue?.hostDispatch).toBe(true);
        expect(host.reads(queue).some(r => r.params.action.kind === "claim")).toBe(false);
        expect(host.reads(submit)).toHaveLength(0);
        return;
      }
      expect(host.reads(submit).map((req) => req.params.inputId)).toEqual(ids.slice(0, 1));
      busy = false;
      await tick();
      await tick();
      expect(host.reads(submit).map((req) => req.params.inputId)).toEqual(ids);
      expect(items).toHaveLength(0);
    } finally {
      visibilityState = "visible";
      await hook.unmount();
      restoreCancel();
      restoreInterval();
    }
  });

  test("a phone recovers an early queue read when the older Host finishes selecting", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws, true);
    host.rows = [v3Row("work")];
    const method = "session-v2/sessions/queue";
    let verified = false;
    host.answers[method] = () => verified ? {
      result: {
        sessionId: "work", hostId: v3HostId, generation: "work-v1", version: 1, paused: false,
        items: [{ id: "desk", inputId: "d", text: "desktop", createdAt: 1, mine: false, status: "queued" }],
      },
    } : v3Error(-32010, "Session write authority unavailable");
    const selected = (sessionId: string) => act(async () => {
      ws.message({
        type: "queue.state", target: { kind: "session", sessionId }, epoch: "legacy",
        revision: 1, entries: [],
      });
      await host.drain(settle);
    });
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId, capabilities: {} });
        await host.drain(settle);
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      await act(async () => { await host.drain(settle); });
      await selected("other");
      expect(host.reads(method)).toHaveLength(1);
      verified = true;
      await selected("work");
      expect(hook.result.current.turnQueue?.entries.map(i => i.text)).toEqual(["desktop"]);
      await selected("work");
      expect(host.reads(method).map(r => r.params.action.kind)).toEqual(["read", "read"]);
      expect(host.reads("session-v2/sessions/submitInput")).toHaveLength(0);
    } finally {
      await hook.unmount();
    }
  });

  test.each(["current", "old", "denied", "lost-write", "rejected", "unconfirmed"])(
    "a busy phone work session uses Host order and only drains its own original input (%s)", async mode => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws, true);
    host.rows = [v3Row("work")];
    const method = "session-v2/sessions/queue";
    const submit = "session-v2/sessions/submitInput";
    let version = 1;
    let n = 0;
    let reject = mode === "rejected";
    let interrupted = mode === "unconfirmed";
    if (interrupted) {
      host.answers[submit] = params => ({ result: { receipt: { ...V3Host.scope(params),
        ...(interrupted ? { status: "unknown" } : { status: "accepted", turnId: "retry" }) } } });
      host.answers["session-v2/sessions/getInputReceipt"] = params =>
        ({ result: { ...V3Host.scope(params), status: "missing" } });
    }
    if (reject) host.answers[submit] = params => ({
      result: { receipt: { ...V3Host.scope(params), ...(reject ?
        { status: "rejected", message: "settings changed" } : { status: "accepted", turnId: "retry" }) } },
    });
    const items: Record<string, unknown>[] = [
      { id: "desk", inputId: "d", text: "desktop", createdAt: 1, mine: false, status: "queued" },
    ];
    host.answers[method] = ({ action }) => {
      if (mode === "old" || (mode === "lost-write" && action.kind === "enqueue"))
        return v3Error(-32601, "unsupported");
      if (mode === "denied") return v3Error(-32010, "revoked");
      let token: string | undefined;
      if (action.kind !== "read") version++;
      if (action.kind === "enqueue")
        items.push({ ...action.item, createdAt: 2, mine: true, status: "queued" });
      if (action.kind === "move") items.unshift(...items.splice(1, 1));
      if (action.kind === "resolve" && interrupted) {
        interrupted = false;
        Object.assign(items[0]!, { retryable: true, removable: true });
      } else if (action.kind === "retry" && mode === "unconfirmed") {
        items[0] = { ...items[0], status: "queued", retryable: undefined, removable: undefined };
      } else if (action.kind === "resolve" && reject) {
        reject = false;
        const failed = items.shift()!;
        items.push({ ...failed, status: "rejected", retryable: true });
      } else if (action.kind === "retry") {
        const failed = items.pop()!;
        items.push({ ...failed, id: "new-key", inputId: "new-key", status: "queued", retryable: undefined });
      } else if (action.kind === "cancel" || action.kind === "resolve")
        items.splice(items.findIndex(i => i.id === action.id), 1);
      if (action.kind === "claim") {
        token = "phone-claim";
        items[0]!.status = "unconfirmed";
      }
      return { result: { sessionId: "work", hostId: v3HostId, generation: "work-v1",
        version, paused: false, items, ...(token && { token }) } };
    };
    const change = async (runState: "running" | "idle") => {
      await act(async () => {
        host.notify("session-v2/session/status", { subscriptionId: "body", n: ++n,
          status: { sessionId: "work", runState, pending: { questions: [], approvals: [] } } });
        host.notify("session-v2/synchronized", { subscriptionId: "body", n: ++n, watermark: n });
        await host.drain(settle);
      });
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId, capabilities: {} });
        await host.drain(settle);
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      await change("running");
      await act(async () => {
        const op = hook.result.current.sendChat({ text: "mobile", attachments: [] });
        await host.drain(settle);
        const sent = await op;
        if (mode === "current" || mode === "old") expect(sent).toBe(true);
      });
      if (mode !== "current" && mode !== "rejected" && mode !== "unconfirmed") {
        expect(host.reads(method).some(r => r.params.action.kind === "read")).toBe(true);
        expect(host.reads(method).filter(r => r.params.action.kind === "enqueue")).toHaveLength(mode === "lost-write" ? 1 : 0);
        expect(host.reads(submit)).toHaveLength(mode === "old" ? 1 : 0);
        return;
      }
      const entries = hook.result.current.turnQueue!.entries;
      expect(entries.map(i => [i.ownDevice, i.text])).toEqual([[false, "desktop"], [true, "mobile"]]);
      const phone = entries[1]!;
      expect(host.reads(submit)).toHaveLength(0);
      await act(async () => {
        hook.result.current.moveQueuedTurn!(phone.id, 0);
        await host.drain(settle);
      });
      expect(hook.result.current.turnQueue!.entries[0]?.id).toBe(phone.id);
      await change("idle");
      await act(async () => { await host.drain(settle); });
      await change("idle");
      expect(host.reads(submit).map(r => r.params.inputId)).toEqual([phone.clientMessageId]);
      if (mode === "rejected" || mode === "unconfirmed") {
        const refused = mode === "rejected";
        expect(hook.result.current.turnQueue!.entries[refused ? 1 : 0]).toMatchObject({
          status: refused ? "failed" : "uncertain", retryable: true,
        });
        await act(async () => {
          hook.result.current.retryQueuedTurn!(phone.id);
          await host.drain(settle);
        });
      } else expect(hook.result.current.turnQueue!.entries.map(i => i.text)).toEqual(["desktop"]);
      await act(async () => {
        hook.result.current.cancelQueuedTurn!("desk");
        await host.drain(settle);
      });
      // The cancellation response renders the new head. Its effect runs
      // after React commits, on the following transport turn.
      await act(async () => { await host.drain(settle); });
      expect(hook.result.current.turnQueue!.entries).toEqual([]);
      expect(host.reads(submit).map(r => r.params.inputId)).toEqual(
        mode === "rejected" ? [phone.clientMessageId, "new-key"] :
        mode === "unconfirmed" ? [phone.clientMessageId, phone.clientMessageId] : [phone.clientMessageId]);
    } finally { await hook.unmount(); }
  });

  test.each([
    ["the Host has no record", "delivered"],
    ["the original arrives before the resend is queued", "enqueue refused"],
    ["the original arrives while the resend waits", "late receipt"],
    ["the receipt is unknown at the claim", "unknown receipt"],
    ["the connection drops while the resend waits", "disconnected"],
    ["the resend is withdrawn from the queue", "withdrawn"],
    ["the same key is queued without a request to resend", "ordinary"],
  ])("a message resent by hand while the phone session is busy: %s", async (_case, scenario) => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    let ws = FakeWebSocket.instances[0]!;
    let host = new V3Host(ws, true);
    const method = "session-v2/sessions/queue";
    const submit = "session-v2/sessions/submitInput";
    const receiptOf = "session-v2/sessions/getInputReceipt";
    let version = 1;
    let n = 0;
    let receipt: object = { status: "missing" };
    let conflict = false;
    let answer: object = { status: "unknown" };
    const items: Record<string, unknown>[] = [];
    const prepare = () => {
      host.rows = [v3Row("work")];
      host.answers[submit] = (params) => ({
        result: { receipt: { ...V3Host.scope(params), ...answer } },
      });
      host.answers[receiptOf] = (params) => ({ result: { ...V3Host.scope(params), ...receipt } });
      host.answers[method] = ({ action }) => {
        let token: string | undefined;
        if (action.kind !== "read") version++;
        if (action.kind === "enqueue") {
          if (conflict) return v3Error(-32022, "Input operation conflicts");
          items.push({ ...action.item, createdAt: 2, mine: true, status: "queued" });
        }
        if (action.kind === "claim") {
          token = "phone-claim";
          items[0]!.status = "unconfirmed";
        }
        if (action.kind === "resolve" && action.outcome === "unconfirmed")
          Object.assign(items[0]!, { retryable: true, removable: true });
        else if (action.kind === "resolve" || action.kind === "cancel") items.shift();
        return {
          result: {
            sessionId: "work",
            hostId: v3HostId,
            generation: "work-v1",
            version,
            paused: false,
            items: items.map((item) => ({ ...item })),
            ...(token && { token }),
          },
        };
      };
    };
    prepare();
    const connect = async () => {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1" },
          sessionReadHostId: v3HostId,
          capabilities: {},
        });
        await host.drain(settle);
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
    };
    const change = async (runState: "running" | "idle") => {
      await act(async () => {
        host.notify("session-v2/session/status", {
          subscriptionId: "body",
          n: ++n,
          status: { sessionId: "work", runState, pending: { questions: [], approvals: [] } },
        });
        host.notify("session-v2/synchronized", { subscriptionId: "body", n: ++n, watermark: n });
        await host.drain(settle);
      });
      await act(async () => {
        await host.drain(settle);
      });
    };
    const draft = new MobileMessageDraft();
    const refresh = () => {};
    const send = () =>
      act(async () => {
        const sent = draft.send(hook.result.current.sendChat, "work", refresh, "default");
        await host.drain(settle);
        await sent;
      });
    const verify = () =>
      act(async () => {
        const read = draft.verify(hook.result.current.checkDelivery, "session", "work", refresh);
        await host.drain(settle);
        await read;
      });
    const kinds = () =>
      host
        .reads(method)
        .map(({ params: { action } }) => action.kind + (action.outcome ? ":" + action.outcome : ""))
        .filter((kind) => kind !== "read");
    try {
      await connect();
      draft.edit("mobile");
      await send();
      expect(host.reads(submit)).toHaveLength(1);
      expect(draft.deliveryUncertain).toBe(true);
      await verify();
      expect([draft.deliveryUncertain, draft.text]).toEqual([false, "mobile"]);
      const key = host.reads(submit)[0]!.params.inputId;

      await change("running");
      answer = { status: "accepted", turnId: "t" };
      if (scenario === "enqueue refused") {
        // The lookup before the resend still misses it; the queue then refuses the key.
        conflict = true;
        const missing = host.answers[method]!;
        host.answers[method] = (params) => {
          if (params.action.kind === "enqueue") receipt = answer;
          return missing(params);
        };
      }
      if (scenario === "ordinary") {
        await act(async () => {
          const sent = hook.result.current.sendChat({
            text: "mobile",
            attachments: [],
            clientMessageId: key,
            permissionMode: "default",
          });
          await host.drain(settle);
          expect(await sent).toBe(true);
        });
        draft.edit("");
      } else await send();
      expect(kinds()).toEqual(["enqueue"]);
      expect(host.reads(submit)).toHaveLength(1);
      // Queued by the Host, or already delivered: either way it left the composer.
      expect([draft.text, draft.deliveryUncertain]).toEqual(["", false]);

      if (scenario === "late receipt") receipt = answer;
      if (scenario === "unknown receipt") receipt = { status: "unknown" };
      if (scenario === "withdrawn") {
        await act(async () => {
          hook.result.current.cancelQueuedTurn!(key);
          await host.drain(settle);
        });
        expect(items).toEqual([]);
        // It was taken back, so nothing is left to call unconfirmed.
        expect(hook.result.current.workSessionRead?.selection?.session?.optimistic).toEqual([]);
      }
      if (scenario === "disconnected") {
        const before = host;
        await act(async () => {
          ws.close();
          hook.result.current.reconnectNow();
          await settle();
        });
        ws = FakeWebSocket.instances.at(-1)!;
        expect(ws).not.toBe(before.ws);
        host = new V3Host(ws, true);
        prepare();
        n = 0;
        await connect();
      }
      await change("idle");
      await change("idle");
      await change("idle");

      const submitted = host.reads(submit).map((read) => read.params.inputId);
      if (scenario === "delivered") {
        expect(submitted).toEqual([key, key]);
        expect(kinds()).toEqual(["enqueue", "claim", "resolve:delivered"]);
        expect(host.reads(submit)[1]!.params.input).toEqual(
          host.reads(method).find((read) => read.params.action.kind === "enqueue")!.params.action
            .item.payload,
        );
      } else if (scenario === "disconnected") {
        // The permission ended with its connection; the Host still offers the row's Retry.
        expect(submitted).toEqual([]);
        expect(kinds()).toEqual(["claim", "resolve:unconfirmed"]);
        expect(items).toMatchObject([{ id: key, status: "unconfirmed", retryable: true }]);
      } else expect(submitted).toEqual([key]);
      if (scenario === "late receipt")
        expect(kinds()).toEqual(["enqueue", "claim", "resolve:delivered"]);
      if (scenario === "unknown receipt" || scenario === "ordinary")
        expect(kinds()).toEqual(["enqueue", "claim", "resolve:unconfirmed"]);
    } finally {
      await hook.unmount();
    }
  });

  test.each([
    "queue unreadable",
    "request lost",
    "reply lost",
    "delivered before the check",
    "busy check",
    "cancelled elsewhere",
  ])(
    "a message sent to a busy session never locks the composer or is queued twice: %s",
    async (scenario) => {
      setupBrowser();
      const hook = await renderHook(() => useRemoteApp());
      const method = "session-v2/sessions/queue";
      const submit = "session-v2/sessions/submitInput";
      const receiptOf = "session-v2/sessions/getInputReceipt";
      let ws = FakeWebSocket.instances[0]!;
      let host = new V3Host(ws, true);
      let version = 1;
      let n = 0;
      let unreadable = scenario === "queue unreadable";
      let losing = scenario !== "queue unreadable";
      let holdReceipt = false;
      let holdHistory = false;
      const deliveredFirst = scenario === "delivered before the check";
      const cancelled = scenario === "cancelled elsewhere";
      const recorded = scenario === "reply lost" || deliveredFirst || cancelled;
      // Until a test lets it, the busy computer gives no queued message its turn.
      let paused = true;
      // The computer's own records; they outlive every phone connection.
      let items: Record<string, any>[] = [];
      const taken: string[] = [];
      const enqueued = new Set<string>();
      // The computer never takes a key twice, also after its message left the queue.
      const keys = new Set<string>();
      const prepare = () => {
        host.rows = [v3Row("work"), v3Row("other")];
        host.answers[submit] = (params) => {
          taken.push(params.inputId);
          return {
            result: { receipt: { ...V3Host.scope(params), status: "accepted", turnId: "t" } },
          };
        };
        const history = host.answers["session-v2/sessions/changes"]!;
        host.answers["session-v2/sessions/changes"] = (params, frame) =>
          holdHistory ? undefined : history(params, frame);
        host.answers[receiptOf] = (params) =>
          holdReceipt
            ? undefined
            : {
                result: {
                  ...V3Host.scope(params),
                  ...(taken.includes(params.inputId)
                    ? { status: "accepted", turnId: "t" }
                    : { status: "missing" }),
                },
              };
        host.answers[method] = ({ sessionId, action }, frame) => {
          if (unreadable) return v3Error(-32603, "unavailable");
          if (action.kind === "enqueue") {
            const first = !enqueued.has(frame.requestId);
            enqueued.add(frame.requestId);
            if (first && keys.has(action.item.inputId))
              return v3Error(-32022, "Input operation conflicts");
            if (first && (!losing || recorded)) {
              keys.add(action.item.inputId);
              version++;
              items.push({ ...action.item, createdAt: 2, mine: true, status: "queued" });
            }
            if (losing) return undefined;
          } else if (action.kind !== "read") version++;
          let token: string | undefined;
          if (action.kind === "claim") {
            token = "claim";
            items[0]!.status = "unconfirmed";
          }
          if (action.kind === "resolve") items = items.filter((item) => item.id !== action.id);
          return {
            result: {
              sessionId,
              hostId: v3HostId,
              generation: sessionId + "-v1",
              version,
              paused,
              items: sessionId === "work" ? items.map((item) => ({ ...item })) : [],
              ...(token && { token }),
            },
          };
        };
      };
      const drain = () => act(async () => host.drain(settle));
      const select = async (id: string) => {
        await act(async () => {
          hook.result.current.selectSession(id);
          await host.drain(settle);
        });
      };
      const connect = async () => {
        prepare();
        await act(async () => {
          ws.open();
          ws.message({
            type: "auth.ok",
            device: { id: "device-1" },
            sessionReadHostId: v3HostId,
            capabilities: {},
          });
          await host.drain(settle);
        });
        await select("work");
      };
      const change = async (runState: "running" | "idle") => {
        await act(async () => {
          host.notify("session-v2/session/status", {
            subscriptionId: "body",
            n: ++n,
            status: { sessionId: "work", runState, pending: { questions: [], approvals: [] } },
          });
          host.notify("session-v2/synchronized", { subscriptionId: "body", n: ++n, watermark: 0 });
          await host.drain(settle);
        });
        await drain();
      };
      const reconnect = async () => {
        await act(async () => {
          ws.close();
          hook.result.current.reconnectNow();
          await settle();
        });
        ws = FakeWebSocket.instances.at(-1)!;
        host = new V3Host(ws, true);
        n = 0;
        losing = false;
        await connect();
      };
      const draft = new MobileMessageDraft();
      const picture = {
        clientId: "picture",
        file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
      };
      const refresh = () => {};
      const send = async () => {
        let sent!: Promise<void>;
        await act(async () => {
          sent = draft.send(hook.result.current.sendChat, "work", refresh, "default");
          await host.drain(settle);
        });
        return { sent };
      };
      const verify = () =>
        act(async () => {
          const read = draft.verify(hook.result.current.checkDelivery, "session", "work", refresh);
          await host.drain(settle);
          await read;
          draft.reconcile(hook.result.current, "work");
        });
      const kept = () => [draft.text, draft.attachments.length, draft.locked];
      try {
        await connect();
        await change("running");
        draft.edit("while busy");
        draft.addAttachments([picture]);
        const { sent } = await send();
        if (scenario === "queue unreadable") {
          await sent;
          // Nothing left the phone, so there is nothing to look up either.
          expect([enqueued.size, kept(), hook.result.current.notice]).toEqual([
            0,
            ["while busy", 1, false],
            translate("zh", "mobile.notice.queueUnread"),
          ]);
          expect(host.reads(receiptOf)).toEqual([]);
          unreadable = false;
          await (await send()).sent;
        } else {
          expect([enqueued.size, draft.locked]).toEqual([1, true]);
          paused = !deliveredFirst;
          if (cancelled) {
            version++;
            items = [];
          }
          holdHistory = deliveredFirst;
          await reconnect();
          if (deliveredFirst) {
            // Claimed before the Session is open again, it could only end unconfirmed.
            expect(items.map((item) => item.status)).toEqual(["queued"]);
            holdHistory = false;
            await drain();
            await drain();
          }
          if (!deliveredFirst) await change("running");
          await sent;
          expect(draft.deliveryUncertain).toBe(true);
          if (scenario === "busy check") {
            // The check is still waiting when the reader leaves and comes back.
            holdReceipt = true;
            let first!: Promise<void>;
            await act(async () => {
              first = draft.verify(hook.result.current.checkDelivery, "session", "work", refresh);
              await host.drain(settle);
            });
            await select("other");
            await select("work");
            await change("running");
            let second!: Promise<void>;
            await act(async () => {
              second = draft.verify(hook.result.current.checkDelivery, "session", "work", refresh);
              await host.drain(settle);
            });
            holdReceipt = false;
            await drain();
            await Promise.all([first, second]);
          } else await verify();
          if (deliveredFirst) {
            expect([taken.length, items, kept()]).toEqual([1, [], ["", 0, false]]);
            return;
          }
          if (scenario === "reply lost") {
            // The queue has it: one row, nothing in the composer and nothing to resend.
            expect([enqueued.size, items.length, kept()]).toEqual([1, 1, ["", 0, false]]);
          } else {
            expect([enqueued.size, items.length, kept()]).toEqual([1, 0, ["while busy", 1, false]]);
            await (await send()).sent;
            expect(enqueued.size).toBe(2);
            if (cancelled) {
              // Its key is spent: the person is told, and sends it as a new message.
              expect([items.length, kept(), hook.result.current.notice]).toEqual([
                0,
                ["while busy", 1, false],
                translate("zh", "mobile.notice.queueRemoved"),
              ]);
              await (await send()).sent;
              expect([keys.size, items.length]).toEqual([2, 1]);
            }
          }
        }
        await verify();
        expect([items.length, kept()]).toEqual([1, ["", 0, false]]);
        const key = items[0]!.inputId;
        // Same key as the first attempt, and the queued message still runs exactly once.
        paused = false;
        version++;
        await reconnect();
        await change("idle");
        expect([taken, items]).toEqual([[key], []]);
        expect(hook.result.current.turnQueue!.entries).toEqual([]);
      } finally {
        await hook.unmount();
      }
    },
  );

  test("a failed work open stays with the conversation while browsing Mimi activity and retrying", async () => {
    let mimi = false;
    setupBrowser();
    const hook = await renderHook(() =>
      useRemoteApp({

        externalCliSessions: mimi,
        externalRoomApprovals: mimi,
      }),
    );
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("work")];
    host.answers[openMethod] = () => v3Error(-32603, "history unavailable");
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    try {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
          capabilities: { turnQueue: 1 },
        });
        await host.drain(settle);
        hook.result.current.selectSession("work");
        ws.message({
          type: "approval.request",
          approvalId: "decision",
          sessionId: "work",
          title: "Read",
          body: "fixture",
          risk: "low",
        });
        await host.drain(settle);
      });
      // B-15: a read failure is shown as an error with a retry, never as an empty conversation.
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "work",
        phase: "error",
        error: "history unavailable",
      });
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["decision"]);
      expect(hook.result.current.notice).toBeUndefined();
      let held!: Promise<boolean>;
      await act(async () => {
        held = hook.result.current.sendChat({ text: "held", attachments: [] });
        await host.drain(settle);
      });
      expect(await held).toBe(false);
      mimi = true;
      await hook.rerender();
      expect(hook.result.current.activeSessionId).toBe("work");
      mimi = false;
      await hook.rerender();
      expect(hook.result.current.workSessionRead.selection?.phase).toBe("error");
      await act(async () => {
        hook.result.current.reloadHistory!();
        held = hook.result.current.sendChat({ text: "held", attachments: [] });
        await host.drain(settle);
      });
      expect(await held).toBe(false);
      expect(host.reads(openMethod)).toHaveLength(2);
      expect(hook.result.current.workSessionRead.selection?.phase).toBe("error");
      expect(hook.result.current.approvals).toHaveLength(1);
      expect(
        sent().some(
          (e) => e.method === "session-v2/sessions/submitInput" || e.type === "chat.send",
        ),
      ).toBe(false);
      // The retry succeeds once the Host can read the Session again.
      host.answers[openMethod] = (params) => v3Opened(v3Row(params.sessionId));
      await act(async () => {
        hook.result.current.reloadHistory!();
        await host.drain(settle);
      });
      expect(host.reads(openMethod)).toHaveLength(3);
      expect(hook.result.current.workSessionRead.selection?.phase).toBe("ready");
    } finally {
      await hook.unmount();
    }
  });

  test.each([
    ["", true],
    ["看图", true],
    ["文字", false],
    ["  ", false],
  ] as const)("ordinary work input sends text %j with image %s", async (text, image) => {
    const { hook, host } = await workHost();
    const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    const file = new File([Uint8Array.from(atob(gif), (c) => c.charCodeAt(0))], "pixel.gif", {
      type: "image/gif",
    });
    try {
      await act(async () => {
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      let pending!: Promise<boolean>;
      await act(async () => {
        pending = hook.result.current.sendChat({
          text,
          attachments: image ? [{ clientId: "picture", file }] : [],
        });
        await host.drain(settle);
      });
      const requests = host.reads("session-v2/sessions/submitInput");
      if (!image && !text.trim()) {
        expect(requests).toEqual([]);
        expect(await pending).toBe(false);
        return;
      }
      expect(requests).toHaveLength(1);
      const [request] = requests;
      expect(request!.params).toMatchObject({
        hostId: v3HostId,
        sessionId: "work",
        channel: "mobile",
      });
      expect(request!.params.input.text).toBe(text);
      expect(request!.params.input.attachments).toEqual(
        image
          ? [
              {
                clientId: "picture",
                name: "pixel.gif",
                mime: "image/gif",
                size: file.size,
                transport: "inline",
                dataUrl: `data:image/gif;base64,${gif}`,
              },
            ]
          : [],
      );
      expect(await pending).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("an unsent binding, a disconnect and a CLI switch each release native history loading", async () => {
    const { hook, ws, host } = await workHost();
    try {
      host.answers[openMethod] = () => undefined;
      await act(async () => {
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      // The binding cannot reach the Host: loading still ends with the open.
      const send = ws.send.bind(ws);
      ws.send = (frame) => {
        if (JSON.parse(frame).type === "session.select")
          throw new Error("socket closed during send");
        send(frame);
      };
      await act(async () => {
        host.reply(host.pending(openMethod)[0]!, v3Opened(v3Row("work")));
        await settle();
      });
      ws.send = send;
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      await act(async () => {
        hook.result.current.selectSession("work");
        await settle();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      await act(async () => {
        hook.result.current.openCcSession("cli", "/repo", "default");
        await settle();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      await act(async () => {
        hook.result.current.selectSession("work");
        await settle();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      await act(async () => {
        ws.close();
        await settle();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(hook.result.current.workSessionRead.selection?.phase).toBe("disconnected");
    } finally {
      await hook.unmount();
    }
  });

  test("view-only CLI uses the room Session and discards late opens across selection and leave", async () => {
    const {hook, ws, host, sent} = await workHost();
    const open = async (id: string) => {
      await act(async () => {
        hook.result.current.openCcSession(id, "/repo", "default");
        await flushMicrotasks();
        const request = sent().findLast((e) => e.type === "ccRoom.openSession");
        expect(request).toMatchObject({view:true, sessionId:id});
        ws.message({type:"ccRoom.opened",sessionId:id, requestId:request.requestId,roomId:id,status:"idle"});
        await host.drain(settle);
      });
    };
    try {
      host.answers[openMethod] = (p) => p.sessionId === "room-first" ? undefined :
        v3Opened(v3Row(p.sessionId, {origin:"cli-room",runtime:"claude-code"}));
      await open("first");
      expect(hook.result.current.loading.roomOpening).toBe(true);
      const held = host.pending(openMethod)[0]!;
      expect(held.params.sessionId).toBe("room-first");
      await open("second");
      await act(async () => {
        host.reply(held, v3Opened(v3Row("room-first")));
        await host.drain(settle);
      });
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "room-second",
        phase: "ready",
      });
      expect(hook.result.current.loading.roomOpening).toBe(false);
      expect(sent().some((event) => event.type === "session.select")).toBe(false);
      await act(async () => { hook.result.current.leaveRoom(); await settle(); });
      expect(hook.result.current.workSessionRead.selection).toBeUndefined();
    } finally { await hook.unmount(); }
  });

  test("offline navigation after disconnect cleanup retains the selected conversation", async () => {
    const { hook, ws, sent } = await connected();
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
        await flushMicrotasks();
        ws.close();
        await flushMicrotasks();
      });
      const revision = hook.result.current.conversationRevision;
      const requests = sent().length;
      await act(async () => {
        hook.result.current.selectSession("another");
        hook.result.current.openCcSession("cli", "/other", "default");
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("native");
      expect(hook.result.current.conversationRevision).toBe(revision);
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(hook.result.current.loading.roomOpening).toBe(false);
      expect(sent()).toHaveLength(requests);
      expect(hook.result.current.notice).toBeTruthy();
    } finally {
      await hook.unmount();
    }
  });

});

test("a dropped connection keeps the open Session's approvals until the Host says which still wait", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const waits = (...ids: string[]) => ({
    questions: [],
    approvals: ids.map((id) => ({ requestId: id, turnId: "turn", itemId: id })),
  });
  const open = async (ws: FakeWebSocket, ...ids: string[]) => {
    const host = new V3Host(ws);
    host.rows = [v3Row("s1", { root: "/project" })];
    const opened = host.answers["session-v2/sessions/open"]!;
    host.answers["session-v2/sessions/open"] = (params, frame) => {
      const reply = opened(params, frame) as { result: object };
      return { result: { ...reply.result, pending: waits(...ids) } };
    };
    host.answers["session-v2/items/read"] = (params: any) => ({
      result: {
        missing: [],
        data: [
          {
            turnId: "turn",
            itemId: params.itemIds[0],
            ordinal: 1,
            updatedOrdinal: 1,
            ordinalInFrame: 0,
            source: { channel: "native" },
            type: "approval",
            status: "completed",
            requestId: params.itemIds[0],
            toolName: "Bash",
            action: { text: "pwd" },
            decision: "denied",
            decidedBy: { kind: "user", surface: "desktop" },
          },
        ],
      },
    });
    ws.open();
    ws.message({
      type: "auth.ok",
      device: { id: "device-1", name: "Phone" },
      sessionReadHostId: v3HostId,
    });
    await host.drain(settle);
    return host;
  };
  const cards = () =>
    hook.result.current.approvals.map((a) => [a.requestId, a.offline === true] as const);
  try {
    const first = FakeWebSocket.instances[0]!;
    await act(async () => {
      const host = await open(first, "answered-elsewhere", "waiting");
      hook.result.current.selectSession("s1");
      await host.drain(settle);
      for (const requestId of ["answered-elsewhere", "waiting"])
        first.message({
          method: "agent/approvalRequest",
          params: {
            sessionId: "s1",
            requestId,
            item: { turnId: "turn", itemId: requestId },
            request: { toolName: "Bash", args: {} },
          },
        });
      await settle();
    });
    expect(cards()).toEqual([
      ["answered-elsewhere", false],
      ["waiting", false],
    ]);
    await act(async () => {
      first.close();
      await settle();
    });
    expect(hook.result.current.activeSessionId).toBe("s1");
    expect(hook.result.current.workSessionRead.draftAuthority).toBeDefined();
    expect(cards()).toEqual([
      ["answered-elsewhere", true],
      ["waiting", true],
    ]);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await settle();
    });
    const next = FakeWebSocket.instances.at(-1)!;
    await act(async () => {
      await open(next, "waiting");
    });
    expect(cards()).toEqual([["waiting", false]]);
    // The card does not just vanish: the Host's record says how it ended, and where.
    expect(hook.result.current.notice).toBe("断线期间，审批已处理：已拒绝 · 电脑");
    await act(async () => {
      hook.result.current.respondApproval("waiting", "approve");
      await settle();
    });
    expect(next.sent.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ type: "approval.respond", approvalId: "waiting" }),
    );
  } finally {
    await hook.unmount();
  }
});

test("the initial active external session establishes viewer selection before its first send", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  try {
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("saved-codex", { runtime: "codex", root: "/project" })];
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      await host.drain(settle);
      hook.result.current.selectSession("saved-codex");
      await host.drain(settle);
    });
    expect(hook.result.current.activeSessionId).toBe("saved-codex");
    // The Host's active Session opens through v3 and then binds this viewer.
    expect(host.reads("session-v2/sessions/open").map((f) => f.params.sessionId)).toEqual([
      "saved-codex",
    ]);
    expect(sent().filter((event) => event.type === "session.select")).toEqual([
      { type: "session.select", sessionId: "saved-codex" },
    ]);
    expect(hook.result.current.workSessionRead.selection?.phase).toBe("ready");
    const before = ws.sent.length;
    await act(async () => {
      host.rows.unshift(v3Row("other-tab"));
      host.directoryVersion++;
      hook.result.current.refreshSessions();
      await host.drain(settle);
    });
    // Another tab's active Session never moves this phone's selection.
    expect(hook.result.current.activeSessionId).toBe("saved-codex");
    expect(
      ws.sent
        .slice(before)
        .map((line) => JSON.parse(line))
        .some(
          (event) => event.type === "session.select" || event.method === "session-v2/sessions/open",
        ),
    ).toBe(false);
  } finally {
    await hook.unmount();
  }
});

describe("useRemoteApp session creation failure recovery", () => {
  for (const failure of ["rejected", "disconnected", "timeout"] as const) {
    test(`a ${failure} creation can be retried without accepting its late acknowledgement`, async () => {
      setupBrowser();
      const originalSet = globalThis.setTimeout;
      const creationTimeouts: Array<() => void> = [];
      const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
        value: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
          if (delay === 30_000) creationTimeouts.push(() => callback(...args));
          return originalSet(callback, delay, ...args);
        },
      });
      const hook = await renderHook(() => useRemoteApp());
      let ws = FakeWebSocket.instances[0]!;
      const unassigned = { projectId: unassignedSessionProject, name: "Unassigned" };
      let host = new V3Host(ws);
      host.projects.push(unassigned);
      const settle = () => new Promise<void>((resolve) => originalSet(resolve, 0));
      const auth = () =>
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
        });
      const lastCreate = () =>
        ws.sent
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "session.create")
          .at(-1)!;
      try {
        await act(async () => {
          ws.open();
          auth();
          await host.drain(settle);
          hook.result.current.newSession({ projectId: null });
          await host.drain(settle);
        });
        const first = lastCreate();
        expect(hook.result.current.sessionCreationFailures).toBe(0);
        await act(async () => {
          ws.message({
            type: "error",
            clientRequestId: "another-request",
            message: "stale rejection",
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.sessionCreationFailures).toBe(0);
        await act(async () => {
          if (failure === "rejected")
            ws.message({
              type: "error",
              clientRequestId: first.clientRequestId,
              message: "project removed",
            });
          else if (failure === "disconnected") ws.close();
          else creationTimeouts.at(-1)!();
          await flushMicrotasks();
        });
        expect(hook.result.current.sessionCreationFailures).toBe(1);
        if (failure === "disconnected") {
          await act(async () => {
            window.dispatchEvent(new Event("online"));
            await flushMicrotasks();
          });
          ws = FakeWebSocket.instances.at(-1)!;
          host = new V3Host(ws);
          host.projects.push(unassigned);
          await act(async () => {
            ws.open();
            auth();
            await host.drain(settle);
          });
        }
        await act(async () => {
          ws.message({
            type: "chat.accepted",
            clientRequestId: first.clientRequestId,
            sessionId: "late-session",
            projectId: null,
            cwd: null,
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.activeSessionId).toBeUndefined();
        await act(async () => {
          hook.result.current.newSession({ projectId: null });
          await flushMicrotasks();
          ws.message({
            type: "chat.accepted",
            clientRequestId: lastCreate().clientRequestId,
            sessionId: "retry-session",
            projectId: null,
            cwd: null,
          });
          await host.drain(settle);
        });
        expect(hook.result.current.activeSessionId).toBe("retry-session");
        expect(hook.result.current.sessionCreationFailures).toBe(1);
      } finally {
        await hook.unmount();
        restoreTimer();
      }
    });
  }
});

describe("selected Desktop management workspace", () => {
  async function fixture(linkReturn = false) {
    setupBrowser();
    if (linkReturn) {
      window.location.pathname = "/mobile/";
      window.location.search = "?view=links&workspace=%2Flink-project";
    }
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (_path, init) => {
      const cwd = decodeURIComponent(new Headers(init?.headers).get("X-CodeShell-Workspace") ?? "");
      requests.push(cwd);
      return Response.json({
        workspace: { path: cwd, settingsScope: "local", skillDirectories: [] },
        defaults: {},
        connections: [],
        catalog: [],
        skills: [],
        mcpServers: [],
        restartRequired: false,
      });
    }) as typeof fetch;
    const noop = () => {};
    const auth = { id: "fixture", username: "fixture", deviceName: "fixture" };
    const hook = await renderHook(() => {
      const app = useRemoteApp();
      return { app, controller: useDesktopController(app, auth, noop) };
    });
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.projects = [
      { projectId: "project", name: "Project" },
      { projectId: "other", name: "Other" },
    ];
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    /** The Host's directory now: `activeId` sits in `cwd`, the other row in its own project. */
    const list = async (activeId: string, cwd: string, omit = false) => {
      await act(async () => {
        const root = (id: string, fallback: string) => (id === activeId ? cwd : fallback);
        const project = (path: string) => (path === "/other" ? "other" : "project");
        host.rows = omit
          ? []
          : [
              v3Row("s1", {
                projectId: project(root("s1", "/primary")),
                root: root("s1", "/primary"),
              }),
              v3Row("s2", { projectId: project(root("s2", "/other")), root: root("s2", "/other") }),
            ];
        host.directoryVersion++;
        hook.result.current.app.refreshSessions();
        await host.drain(settle);
        await host.drain(settle);
      });
    };
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      ws.message({
        type: "room.projects.ok",
        projects: [
          {
            id: "project",
            name: "Project",
            path: "/primary",
            roots: [{ path: "/primary" }, { path: "/secondary" }],
          },
          { id: "other", name: "Other", path: "/other" },
        ],
      });
      await host.drain(settle);
    });
    await list("s1", "/primary");
    const select = async (id: string) =>
      act(async () => {
        hook.result.current.controller.selectSession(id);
        await host.drain(settle);
      });
    return {
      hook,
      ws,
      host,
      settle,
      list,
      select,
      requests,
      async close() {
        await hook.unmount();
        globalThis.fetch = originalFetch;
      },
    };
  }

  test("a selected Session follows its authoritative root migration and retains it across missing catalog metadata", async () => {
    const f = await fixture();
    try {
      await f.select("s1");
      await f.list("s1", "/secondary");
      expect(f.hook.result.current.app.activeCwd).toBe("/secondary");
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/secondary");
      expect(getApiWorkspace()).toBe("/secondary");
      await f.list("s1", "/secondary", true);
      // A project page omitting a row is not evidence that its confirmed root changed.
      expect(f.hook.result.current.app.activeCwd).toBe("/secondary");
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/secondary");
      await act(async () => {
        visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        await flushMicrotasks();
        visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(f.requests.at(-1)).toBe("/secondary");
      await act(async () => {
        f.ws.close();
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const reconnected = FakeWebSocket.instances.at(-1)!;
      expect(reconnected).not.toBe(f.ws);
      const again = new V3Host(reconnected);
      again.projects = f.host.projects;
      again.rows = f.host.rows.length
        ? f.host.rows
        : [v3Row("s1", { projectId: "project", root: "/secondary" })];
      await act(async () => {
        reconnected.open();
        reconnected.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
        });
        await again.drain(f.settle);
      });
      await act(async () => {
        f.hook.result.current.app.refreshSessions();
        await again.drain(f.settle);
      });
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/secondary");
      expect(f.requests.at(-1)).toBe("/secondary");
    } finally {
      await f.close();
    }
  });

  test("selection across scopes and pending creation keep their target when an earlier Session list arrives", async () => {
    const f = await fixture();
    try {
      await f.select("s1");
      // Switching scope clears the old catalog. Reopen all-project history and
      // receive its metadata before selecting a row from the other project.
      await act(async () => {
        f.hook.result.current.app.refreshSessions([]);
        await flushMicrotasks();
      });
      await f.list("s1", "/primary");
      await f.select("s2");
      await f.list("s1", "/secondary");
      expect(f.hook.result.current.app.activeSessionId).toBe("s2");
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/other");
      await act(async () => {
        f.hook.result.current.controller.newSession();
        await flushMicrotasks();
      });
      await f.list("s1", "/primary");
      expect(f.hook.result.current.app.activeSessionId).toBeUndefined();
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/other");
      expect(getApiWorkspace()).toBe("/other");
    } finally {
      await f.close();
    }
  });

  test("Link return and pending CLI selection keep their explicit management scope", async () => {
    const f = await fixture(true);
    try {
      // The Link return initially scopes its catalog to /link-project. Explicit
      // all-project history supplies the other Session's metadata before selection.
      await act(async () => {
        f.hook.result.current.app.refreshSessions([]);
        await flushMicrotasks();
      });
      await f.list("s1", "/secondary");
      expect(f.hook.result.current.app.activeSessionId).toBeUndefined();
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/link-project");
      await f.select("s1");
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/secondary");
      const sidebar = f.hook.result.current.controller.renderSidebar!({
        guard: (action) => action(),
        conversation: (action) => action(),
      }) as any;
      await act(async () => {
        sidebar.props.app.openCcSession("cli-thread", "/cli-target", "default");
        await flushMicrotasks();
      });
      await f.list("s1", "/primary");
      expect(f.hook.result.current.controller.workspaceCwd).toBe("/cli-target");
      expect(getApiWorkspace()).toBe("/cli-target");
    } finally {
      await f.close();
    }
  });
});

describe("useRemoteApp notice lifetime", () => {
  test("local notices follow the phone language without replacing the timer or translating identical Host text", async () => {
    setupBrowser();
    const timers = trackNoticeTimers();
    const hook = await renderHook(() => useRemoteApp({ workSessionV2: true }));
    const ws = FakeWebSocket.instances[0]!;
    const zh = "请从电脑已登记的项目列表中选择工作区。";
    const en = "Choose a workspace from the projects registered on your computer.";
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
      });
      const before = [...ws.sent];
      await act(async () => {
        expect(hook.result.current.newSession("/not-registered")).toBe(false);
      });
      expect(hook.result.current.notice).toBe(zh);
      const timer = timers.records.at(-1)!;
      await act(async () => setRuntimeUILanguage("en"));
      expect(hook.result.current.notice).toBe(en);
      expect(timers.records.at(-1)).toBe(timer);
      expect(timer.cancelled).toBe(false);
      // Same rendered text, different source. Even a later locale change must keep it literal.
      await act(async () => ws.message({ type: "error", message: en }));
      await act(async () => setRuntimeUILanguage("zh"));
      expect(hook.result.current.notice).toBe(en);
      await act(async () => ws.message({ type: "queue.error", message: zh }));
      await act(async () => setRuntimeUILanguage("en"));
      expect(hook.result.current.notice).toBe(zh);
      expect(FakeWebSocket.instances).toEqual([ws]);
      expect(ws.sent).toEqual(before);
      expect(hook.result.current.sessionCreationFailures).toBe(0);
    } finally {
      await hook.unmount();
      setRuntimeUILanguage(undefined);
      timers.restore();
    }
  });

  function trackNoticeTimers() {
    const originalSet = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    const records: Array<{
      handle: ReturnType<typeof setTimeout>;
      callback: () => void;
      cancelled: boolean;
      fired: number;
    }> = [];
    const restoreSet = defineTestProperty(globalThis, "setTimeout", {
      value: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        const handle = originalSet(callback, delay, ...args);
        if (delay === 5000)
          records.push({ handle, callback: () => callback(...args), cancelled: false, fired: 0 });
        return handle;
      },
      writable: true,
    });
    const restoreClear = defineTestProperty(globalThis, "clearTimeout", {
      value: (handle: ReturnType<typeof setTimeout>) => {
        const record = records.find((entry) => entry.handle === handle);
        if (record) record.cancelled = true;
        return originalClear(handle);
      },
      writable: true,
    });
    return {
      records,
      expire(record: (typeof records)[number], alreadyQueued = false) {
        originalClear(record.handle);
        if (!record.cancelled || alreadyQueued) {
          record.fired++;
          record.callback();
        }
      },
      restore() {
        for (const record of records) originalClear(record.handle);
        restoreClear();
        restoreSet();
      },
    };
  }

  async function connectNoticeFixture() {
    setupBrowser();
    let fetches = 0;
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        fetches++;
        throw new Error("Notice lifetime tests must not make an HTTP request");
      },
      writable: true,
    });
    let hook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useRemoteApp>>>> | undefined;
    try {
      hook = await renderHook(() => useRemoteApp());
      const ws = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] });
        await flushMicrotasks();
      });
      // Upload tickets and send acknowledgements remain on the CLI room path;
      // work Sessions submit through Session v3 receipts instead.
      await act(async () => {
        hook!.result.current.selectProject("/repo");
        hook!.result.current.openCcSession("thread-cli", "/repo", "default");
        await flushMicrotasks();
        ws.message({
          type: "ccRoom.opened",
          roomId: "room-cli",
          sessionId: "thread-cli",
          status: "running",
        });
        ws.message({
          type: "room.list.ok",
          rooms: [
            {
              id: "room-cli",
              name: "CLI",
              cwd: "/repo",
              kind: "claude-code",
              permissionMode: "default",
              createdAt: 1,
              lastActiveAt: 1,
              open: true,
              observing: false,
            },
          ],
        });
        await flushMicrotasks();
      });
      return { hook, ws, restoreFetch, fetches: () => fetches };
    } catch (error) {
      try {
        await hook?.unmount();
      } finally {
        restoreFetch();
      }
      throw error;
    }
  }

  for (const mode of ["cancel", "queued", "mounted"] as const) {
    test(`a real notice ${mode === "mounted" ? "expires while mounted" : mode === "queued" ? "queued expiry is inert after unmount" : "timer is cancelled on unmount"}`, async () => {
      const timers = trackNoticeTimers();
      let fixture: Awaited<ReturnType<typeof connectNoticeFixture>> | undefined;
      try {
        fixture = await connectNoticeFixture();
        const { hook, ws } = fixture;
        await act(async () => {
          ws.message({ type: "error", message: "fixture notice" });
          await flushMicrotasks();
        });
        expect(hook.result.current.notice).toBe("fixture notice");
        expect(timers.records).toHaveLength(1);
        const timer = timers.records[0]!;
        if (mode === "mounted") {
          await act(async () => {
            timers.expire(timer);
            await flushMicrotasks();
          });
          expect(timer.fired).toBe(1);
          expect(hook.result.current.notice).toBeUndefined();
        } else {
          await hook.unmount();
          if (mode === "cancel") {
            expect(timer.cancelled).toBe(true);
            timers.expire(timer);
            expect(timer.fired).toBe(0);
          } else {
            // A callback already queued before clearTimeout must remain inert
            // under the same native-host boundary used by model-probe.test.ts.
            const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")!;
            try {
              Reflect.deleteProperty(globalThis, "window");
              expect(() => timers.expire(timer, true)).not.toThrow();
            } finally {
              Object.defineProperty(globalThis, "window", descriptor);
            }
            expect(timer.fired).toBe(1);
          }
        }
        expect(fixture.fetches()).toBe(0);
      } finally {
        try {
          await fixture?.hook.unmount();
        } finally {
          fixture?.restoreFetch();
          timers.restore();
        }
      }
    });
  }

  for (const source of ["client", "Host"] as const) {
    test(`local notices keep the source of an identical ${source} upload error`, async () => {
      const { hook, ws, restoreFetch, fetches } = await connectNoticeFixture();
      const timers = capturedTimers([10_000]);
      const message = "请求附件上传凭证超时。";
      try {
        const file = new File([new Uint8Array(256 * 1024 + 1)], "test.png", { type: "image/png" });
        await act(async () => {
          const sent = hook.result.current.sendChat({
            text: "",
            attachments: [{ clientId: "picture", file }],
          });
          await flushMicrotasks();
          if (source === "client") timers.last(10_000)!();
          else ws.message({ type: "attachment.upload.failed", clientId: "picture", message });
          expect(await sent).toBe(false);
        });
        expect(hook.result.current.notice).toBe("附件发送失败：" + message);
        const frames = [...ws.sent];
        await act(async () => setRuntimeUILanguage("en"));
        const detail = source === "client" ? "Attachment upload ticket timed out" : message;
        expect(hook.result.current.notice).toBe("Could not send attachments: " + detail);
        expect(ws.sent).toEqual(frames);
        expect(fetches()).toBe(0);
      } finally {
        await hook.unmount();
        setRuntimeUILanguage(undefined);
        timers.restore();
        restoreFetch();
      }
    });
  }

  for (const pending of ["ack", "upload"] as const) {
    test(`unmount rejection of a real ${pending} waiter cannot create another notice timer`, async () => {
      const timers = trackNoticeTimers();
      let fixture: Awaited<ReturnType<typeof connectNoticeFixture>> | undefined;
      let sent: Promise<boolean> | undefined;
      try {
        fixture = await connectNoticeFixture();
        const { hook, ws } = fixture;
        await act(async () => {
          sent = hook.result.current.sendChat({
            text: pending === "ack" ? "pending message" : "",
            attachments:
              pending === "upload"
                ? [
                    {
                      clientId: "pending-image",
                      file: new File([new Uint8Array(256 * 1024 + 1)], "pending.png", {
                        type: "image/png",
                      }),
                    },
                  ]
                : [],
          });
          await flushMicrotasks();
        });
        expect(ws.sent.map((line) => JSON.parse(line)).map((event) => event.type)).toContain(
          pending === "ack" ? "room.send" : "attachment.upload.begin",
        );
        expect(timers.records).toHaveLength(0);
        await hook.unmount();
        expect(await sent).toBe(false);
        expect(timers.records).toHaveLength(0);
        expect(fixture.fetches()).toBe(0);
      } finally {
        try {
          await fixture?.hook.unmount();
          await sent;
        } finally {
          fixture?.restoreFetch();
          timers.restore();
        }
      }
    });
  }
});

describe("useRemoteApp session unread", () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  async function directory() {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("s1", { lastActivityAt: 10 }), v3Row("s2", { lastActivityAt: 20 })];
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      await host.drain(settle);
    });
    /** The Host reports new activity; the phone rereads its directory. */
    const advance = async (activity: Record<string, number>) => {
      host.rows = host.rows.map((row) =>
        activity[row.sessionId] === undefined
          ? row
          : { ...row, lastActivityAt: activity[row.sessionId]! },
      );
      await act(async () => {
        hook.result.current.refreshSessions();
        await host.drain(settle);
      });
    };
    return { hook, host, advance };
  }

  test("a background session whose directory activity advances is unread until it is opened", async () => {
    const { hook, host, advance } = await directory();
    try {
      // The first directory only sets the baseline.
      expect([...hook.result.current.unreadSessionIds]).toEqual([]);
      await act(async () => {
        hook.result.current.selectSession("s1");
        await host.drain(settle);
      });
      expect(hook.result.current.workSessionRead.selection?.phase).toBe("ready");
      await advance({ s1: 30, s2: 40 });
      // The open Session never becomes unread; the background one does.
      expect([...hook.result.current.unreadSessionIds]).toEqual(["s2"]);
      expect(hook.result.current.sessions.find((row) => row.id === "s2")?.updatedAt).toBe(40);
      await advance({ s2: 40 });
      expect([...hook.result.current.unreadSessionIds]).toEqual(["s2"]);
      await act(async () => {
        hook.result.current.selectSession("s2");
        await host.drain(settle);
      });
      expect(hook.result.current.unreadSessionIds.has("s2")).toBe(false);
      await advance({ s2: 50 });
      expect(hook.result.current.unreadSessionIds.has("s2")).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a newly listed session and an unchanged reread set no marker", async () => {
    const { hook, host, advance } = await directory();
    try {
      host.rows = [...host.rows, v3Row("s3", { lastActivityAt: 99 })];
      await advance({});
      expect(hook.result.current.sessions.map((row) => row.id)).toContain("s3");
      expect([...hook.result.current.unreadSessionIds]).toEqual([]);
      await advance({ s3: 99, s1: 10 });
      expect([...hook.result.current.unreadSessionIds]).toEqual([]);
      await advance({ s3: 100 });
      expect([...hook.result.current.unreadSessionIds]).toEqual(["s3"]);
    } finally {
      await hook.unmount();
    }
  });
});

describe("useRemoteApp mobile image sends", () => {
  test("offline navigation stays put and a composer cannot send to another session", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", capabilities: {} });
        await flushMicrotasks();
      });
      await act(async () => {
        expect(hook.result.current.selectSession("A")).toBe(true);
        await flushMicrotasks();
      });
      await act(async () => {
        expect(
          await hook.result.current.sendChat({
            text: "for B",
            expectedSessionId: "B",
            attachments: [],
          }),
        ).toBe(false);
        ws.close();
        await flushMicrotasks();
      });
      await act(async () => {
        expect(hook.result.current.selectSession("B")).toBe(false);
        expect(hook.result.current.newSession()).toBe(false);
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("A");
      expect(ws.sent.map((line) => JSON.parse(line).type)).not.toContain("chat.send");
    } finally {
      await hook.unmount();
    }
  });

  test("an unacknowledged intent cannot reuse its prepared payload in a different session", async () => {
    setupBrowser();
    let uploads = 0;
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        uploads++;
        throw new Error("No upload expected");
      },
      writable: true,
    });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const rows = [v3Row("original-A"), v3Row("different-B")];
    const connect = async (ws: FakeWebSocket, prepare: (host: V3Host) => void = () => {}) => {
      const host = new V3Host(ws);
      host.rows = rows;
      prepare(host);
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
          capabilities: { nativeModelSelection: 1 },
        });
        await host.drain(settle);
      });
      return host;
    };
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    let pending!: Promise<boolean>;
    try {
      const host = await connect(first);
      // The Host never answers this submit: its outcome stays unknown.
      delete host.answers["session-v2/sessions/submitInput"];
      await act(async () => {
        hook.result.current.selectSession("original-A");
        await host.drain(settle);
      });
      await act(async () => {
        pending = hook.result.current.sendChat({
          text: "original task",
          attachments: [],
          nativeConnectionId: "shared-id",
        });
        await host.drain(settle);
      });
      const [submit] = host.reads("session-v2/sessions/submitInput");
      expect(submit!.params.sessionId).toBe("original-A");
      const inputId = submit!.params.inputId as string;
      await act(async () => {
        first.close();
        await flushMicrotasks();
      });
      expect(await pending).toBe(false);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const second = FakeWebSocket.instances.at(-1)!;
      // The Host still cannot say whether the original input arrived.
      const again = await connect(second, (host) => {
        host.answers["session-v2/sessions/getInputReceipt"] = (params) => ({
          result: { ...params, status: "unknown" },
        });
      });
      await act(async () => {
        hook.result.current.selectSession("different-B");
        await again.drain(settle);
      });
      let retry!: Promise<boolean>;
      await act(async () => {
        retry = hook.result.current.sendChat({
          text: "original task",
          attachments: [],
          nativeConnectionId: "shared-id",
          clientMessageId: inputId,
        });
        await again.drain(settle);
      });
      // The retry only asks about the original Session's receipt; nothing goes to B.
      expect(again.reads("session-v2/sessions/submitInput")).toEqual([]);
      const checks = again.reads("session-v2/sessions/getInputReceipt");
      expect(checks.length).toBeGreaterThan(0);
      expect(new Set(checks.map((frame) => frame.params.sessionId))).toEqual(
        new Set(["original-A"]),
      );
      expect(await retry).toBe(false);
      expect(uploads).toBe(0);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });

  test("a reconnect to an older Host retires native selection capability without downgrading an uncertain intent", async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("No upload expected");
      },
      writable: true,
    });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    const host = new V3Host(first);
    host.rows = [v3Row("owned")];
    delete host.answers["session-v2/sessions/submitInput"];
    let accepted!: Promise<boolean>;
    let uncertainId: string | undefined;
    try {
      await act(async () => {
        first.open();
        first.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
          capabilities: { nativeModelSelection: 1 },
        });
        await host.drain(settle);
        hook.result.current.selectSession("owned");
        await host.drain(settle);
      });
      expect(hook.result.current.nativeModelSelection).toBe(true);
      await act(async () => {
        accepted = hook.result.current.sendChat({
          text: "owned intent",
          attachments: [],
          nativeConnectionId: "owned-native",
          onUncertain: (id) => {
            uncertainId = id;
          },
        });
        await host.drain(settle);
      });
      const [submit] = host.reads("session-v2/sessions/submitInput");
      expect(submit!.params.input.nativeConnectionId).toBe("owned-native");
      await act(async () => {
        first.close();
        await flushMicrotasks();
      });
      expect(await accepted).toBe(false);
      expect(hook.result.current.nativeModelSelection).toBe(false);
      expect(uncertainId).toBe(submit!.params.inputId);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const older = FakeWebSocket.instances.at(-1)!;
      expect(older).not.toBe(first);
      await act(async () => {
        older.open();
        older.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
      expect(hook.result.current.nativeModelSelection).toBe(false);
      const stillUncertain: string[] = [];
      await act(async () => {
        expect(
          await hook.result.current.sendChat({
            text: "owned intent",
            attachments: [],
            nativeConnectionId: "owned-native",
            clientMessageId: uncertainId,
            onUncertain: (id) => stillUncertain.push(id),
          }),
        ).toBe(false);
      });
      expect(stillUncertain).toEqual([uncertainId!]);
      expect(hook.result.current.notice).toContain("不支持这项原生模型选择");
      // An older Host serves no Session v3: a new work input is refused, never downgraded.
      await act(async () => {
        expect(
          await hook.result.current.sendChat({
            text: "independent external intent",
            attachments: [],
            modelKey: "codex/owned",
          }),
        ).toBe(false);
      });
      expect(
        older.sent
          .map((line) => JSON.parse(line))
          .filter(
            (event) =>
              event.type === "chat.send" || event.method === "session-v2/sessions/submitInput",
          ),
      ).toEqual([]);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });

  test("waits for a large-image ticket + PUT, then sends one image-only chat turn", async () => {
    setupBrowser();
    const puts: Array<{ url: string; size: number }> = [];
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async (url: string, init?: RequestInit) => {
        expect(init?.body).toBe(file);
        puts.push({ url, size: (init?.body as Blob).size });
        return new Response(null, { status: 201 });
      },
      writable: true,
    });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("work")];
    const prepare = host.answers[mobilePrepareInputAttachments]!;
    delete host.answers[mobilePrepareInputAttachments];
    const file = new File([new Uint8Array(256 * 1024 + 1)], "large.png", { type: "image/png" });
    try {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
          workAttachmentUploads: 1,
          capabilities: { nativeModelSelection: 1 },
        });
        await host.drain(settle);
        hook.result.current.selectSession("work");
        await host.drain(settle);
      });
      let sent!: Promise<boolean>;
      await act(async () => {
        sent = hook.result.current.sendChat({
          text: "",
          nativeConnectionId: "owned-native-image",
          permissionMode: "default",
          attachments: [{ clientId: "img-1", file }],
        });
        await host.drain(settle);
      });
      const [ticket] = host.pending(mobilePrepareInputAttachments);
      expect(ticket!.params.uploads).toMatchObject([
        { clientId: "img-1", name: "large.png", mime: "image/png", size: 256 * 1024 + 1 },
      ]);
      expect(host.reads("session-v2/sessions/submitInput")).toEqual([]);
      // A permission change while the image uploads does not alter this input.
      await act(async () => hook.result.current.setPermissionMode("bypassPermissions"));
      await act(async () => {
        host.reply(ticket!, prepare(ticket!.params, ticket!)!);
        await host.drain(settle);
      });
      const uploadId = "0".repeat(32);
      expect(puts).toEqual([{ url: "/api/mobile/uploads/" + uploadId, size: 256 * 1024 + 1 }]);
      const [submit] = host.reads("session-v2/sessions/submitInput");
      expect(submit!.params.input).toMatchObject({
        text: "",
        nativeConnectionId: "owned-native-image",
        permissionMode: "default",
        attachments: [
          {
            transport: "upload",
            clientId: "img-1",
            uploadId,
            name: "large.png",
            mime: "image/png",
          },
        ],
      });
      expect(await sent).toBe(true);
      expect(host.reads("session-v2/sessions/submitInput")).toHaveLength(1);
      expect(ws.sent.map((line) => JSON.parse(line).type)).not.toContain("chat.send");
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });

  test("keeps the draft result false when the socket drops during a large-image PUT", async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        FakeWebSocket.instances[0]!.close();
        return new Response(null, { status: 201 });
      },
      writable: true,
    });
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });

    const file = new File([new Uint8Array(256 * 1024 + 1)], "large.png", {
      type: "image/png",
    });
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = hook.result.current.sendChat({
        text: "keep me",
        attachments: [{ clientId: "img-drop", file }],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "attachment.upload.ready",
        clientId: "img-drop",
        uploadId: "upload-drop",
        putUrl: "/api/mobile/uploads/drop",
        expiresAt: Date.now() + 10_000,
      });
      expect(await sent).toBe(false);
      await flushMicrotasks();
    });

    expect(
      ws.sent.map((payload) => JSON.parse(payload)).some((event) => event.type === "chat.send"),
    ).toBe(false);
    expect(hook.result.current.chat.items.some((item) => item.kind === "user")).toBe(false);
    await hook.unmount();
    restoreFetch();
  });
});

describe("confirmed empty draft reconnect", () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const auth = { type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId };
  const hostFor = (ws: FakeWebSocket) => {
    const host = new V3Host(ws);
    host.projects.push(
      { projectId: "original-project", name: "Original" },
      { projectId: unassignedSessionProject, name: "Unassigned" },
    );
    return host;
  };
  let nextHost: V3Host | undefined;
  async function draft(
    target: { projectId: string | null; rootId?: string } = { projectId: null },
    inherit?: "desktop",
  ) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    const host = hostFor(first);
    await act(async () => {
      first.open();
      first.message(auth);
      await host.drain(settle);
    });
    await act(async () => {
      hook.result.current.newSession(target, undefined, inherit);
      await flushMicrotasks();
    });
    const create = first.sent
      .map((line) => JSON.parse(line))
      .findLast((event) => event.type === "session.create");
    await act(async () => {
      first.message({
        type: "chat.accepted",
        clientRequestId: create.clientRequestId,
        sessionId: "empty-old",
        cwd: target.projectId ? "/original-root" : null,
        ...target,
      });
      await flushMicrotasks();
    });
    return { hook, first, host, create };
  }
  const receiptOf = "session-v2/sessions/getInputReceipt";
  const submitTo = "session-v2/sessions/submitInput";
  async function reconnect(
    first: FakeWebSocket,
    rows: ReturnType<typeof v3Row>[] = [],
    options: { capabilities?: object; answers?: V3Host["answers"] } = {},
  ) {
    await act(async () => {
      first.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const next = FakeWebSocket.instances.at(-1)!;
    expect(next).not.toBe(first);
    const host = hostFor(next);
    nextHost = host;
    host.rows = rows;
    Object.assign(host.answers, options.answers);
    await act(async () => {
      next.open();
      next.message({ ...auth, capabilities: options.capabilities });
      next.message({ type: "permission.mode", sessionId: "empty-old", mode: "bypassPermissions" });
      // The directory read decides whether the empty draft was registered meanwhile.
      await host.drain(settle);
    });
    return next;
  }
  for (const target of [
    { projectId: null },
    { projectId: "original-project", rootId: "original-root" },
  ]) {
    test(`reconnect recreates only the confirmed empty draft under its original target ${target.projectId}`, async () => {
      const { hook, first, create } = await draft(target);
      try {
        await act(async () => {
          hook.result.current.setPermissionMode("acceptEdits");
          await flushMicrotasks();
        });
        const next = await reconnect(first);
        const sent = () => next.sent.map((line) => JSON.parse(line));
        const replacement = sent().findLast((event) => event.type === "session.create");
        expect(replacement).toMatchObject({ ...target, permissionMode: "acceptEdits" });
        expect(replacement.clientRequestId).not.toBe(create.clientRequestId);
        expect(hook.result.current.emptySessionReplacement).toEqual({
          fromSessionId: "empty-old",
          status: "pending",
        });
        expect(hook.result.current.activeSessionId).toBe("empty-old");
        expect(
          await hook.result.current.sendChat({ text: "must remain draft", attachments: [] }),
        ).toBe(false);
        expect(sent().some((event) => ["chat.send", "session.select"].includes(event.type))).toBe(
          false,
        );
        await act(async () => {
          next.message({
            type: "chat.accepted",
            clientRequestId: create.clientRequestId,
            sessionId: "late-original",
          });
          next.message({ type: "chat.accepted", sessionId: "uncorrelated" });
          await flushMicrotasks();
        });
        expect(hook.result.current.activeSessionId).toBe("empty-old");
        await act(async () => {
          next.message({
            type: "chat.accepted",
            clientRequestId: replacement.clientRequestId,
            sessionId: "empty-new",
            cwd: target.projectId ? "/original-root" : null,
            ...target,
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.activeSessionId).toBe("empty-new");
        expect(hook.result.current.emptySessionReplacement).toEqual({
          fromSessionId: "empty-old",
          toSessionId: "empty-new",
          status: "complete",
        });
        expect(hook.result.current.loading.sessionHistory).toBe(false);
        expect(sent().some((event) => event.type === "chat.send")).toBe(false);
      } finally {
        await hook.unmount();
      }
    });
  }
  test("an empty replacement preserves the initial desktop permission inheritance", async () => {
    const { hook, first, create } = await draft({ projectId: null }, "desktop");
    try {
      expect(create.inheritDesktopPermission).toBe(true);
      const next = await reconnect(first);
      const replacement = next.sent
        .map((line) => JSON.parse(line))
        .findLast((e) => e.type === "session.create");
      expect(replacement.inheritDesktopPermission).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("local notices relabel a replacement timeout and a failed manual retry without another create", async () => {
    const { hook, first } = await draft();
    const timers = capturedTimers([30_000]);
    try {
      const next = await reconnect(first);
      const before = [...next.sent];
      expect(hook.result.current.emptySessionReplacement?.status).toBe("pending");
      await act(async () => setRuntimeUILanguage("en"));
      await act(async () => timers.last(30_000)!());
      expect(hook.result.current.notice).toContain("Recreating the empty session timed out");
      await act(async () => setRuntimeUILanguage("zh"));
      expect(hook.result.current.notice).toBe("重新建立空白会话超时，输入内容已保留，请重试。");
      expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
      // The transport closes before the close event reaches the app.
      next.readyState = FakeWebSocket.CLOSED;
      await act(async () => {
        await hook.result.current.retryEmptySessionReplacement?.();
      });
      expect(hook.result.current.notice).toBe("连接已变化，输入内容已保留，请重试建立会话。");
      await act(async () => setRuntimeUILanguage("en"));
      expect(hook.result.current.notice).toContain("The connection changed. Your draft is saved.");
      expect(hook.result.current.activeSessionId).toBe("empty-old");
      expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
      expect(next.sent).toEqual(before);
      expect(FakeWebSocket.instances).toEqual([first, next]);
    } finally {
      await hook.unmount();
      setRuntimeUILanguage(undefined);
      timers.restore();
    }
  });

  test("failed replacement remains blocked and retries explicitly; a later navigation retires both acknowledgements", async () => {
    const { hook, first } = await draft();
    try {
      const next = await reconnect(first);
      const sent = () => next.sent.map((line) => JSON.parse(line));
      const replacement = sent().findLast((event) => event.type === "session.create");
      await act(async () => {
        next.message({
          type: "error",
          clientRequestId: replacement.clientRequestId,
          message: "root unavailable",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
      expect(hook.result.current.activeSessionId).toBe("empty-old");
      expect(await hook.result.current.sendChat({ text: "do not submit", attachments: [] })).toBe(
        false,
      );
      await act(async () => {
        hook.result.current.retryEmptySessionReplacement?.();
        // The retry first rereads the directory on the current socket.
        await nextHost!.drain(settle);
      });
      const retry = sent().findLast((event) => event.type === "session.create");
      expect(retry.clientRequestId).not.toBe(replacement.clientRequestId);
      await act(async () => {
        hook.result.current.selectSession("existing");
        next.message({
          type: "chat.accepted",
          clientRequestId: replacement.clientRequestId,
          sessionId: "old-replacement",
        });
        next.message({
          type: "chat.accepted",
          clientRequestId: retry.clientRequestId,
          sessionId: "late-retry",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("existing");
      expect(hook.result.current.emptySessionReplacement).toBeUndefined();
      expect(sent().filter((event) => event.type === "chat.send")).toHaveLength(0);
    } finally {
      await hook.unmount();
    }
  });
  /** The first message leaves a new Session, and nothing more is heard of it. */
  async function firstMessage(
    hook: Awaited<ReturnType<typeof draft>>["hook"],
    first: FakeWebSocket,
  ) {
    const composer = new MobileMessageDraft();
    composer.edit("first message");
    composer.addAttachments([
      {
        clientId: "picture",
        file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
      },
    ]);
    let left!: Promise<void>;
    await act(async () => {
      left = composer.send(hook.result.current.sendChat, "empty-old", () => {});
      await settle();
    });
    const submit = first.sent
      .map((line) => JSON.parse(line))
      .findLast((event) => event.method === submitTo);
    const { input: _input, channel: _channel, ...key } = submit.params;
    return { composer, drafts: new Map([["old", composer]]), left, key };
  }
  const kept = (composer: MobileMessageDraft) => [
    composer.text,
    composer.attachments.length,
    composer.locked,
  ];
  const replaced = async (hook: Awaited<ReturnType<typeof draft>>["hook"], next: FakeWebSocket) => {
    const create = next.sent
      .map((line) => JSON.parse(line))
      .findLast((event) => event.type === "session.create");
    await act(async () => {
      next.message({
        type: "chat.accepted",
        clientRequestId: create.clientRequestId,
        sessionId: "empty-new",
        cwd: null,
        projectId: null,
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.emptySessionReplacement).toEqual({
      fromSessionId: "empty-old",
      toSessionId: "empty-new",
      status: "complete",
    });
    return create;
  };

  test("a first message lost on the way is a draft again in the Session that replaces its own", async () => {
    const { hook, first } = await draft();
    try {
      const { composer, drafts, left, key } = await firstMessage(hook, first);
      const next = await reconnect(first, [], {
        capabilities: { sessionReplacement: 1 },
        answers: { [receiptOf]: v3Revoked },
      });
      await left;
      expect(kept(composer)).toEqual(["first message", 1, true]);
      const create = await replaced(hook, next);
      // The computer makes sure that the first one did not arrive and no longer can.
      expect(create.unanswered).toEqual([key]);
      const order = nextHost!.reads(receiptOf);
      expect(order.map((read) => read.params.inputId)).toContain(key.inputId);
      moveUnusedWorkDraft(drafts, "old", "new");
      expect([...drafts]).toEqual([["new", composer]]);
      expect(kept(composer)).toEqual(["first message", 1, false]);
      // Nothing goes out again by itself, and the person's own send goes out once.
      expect(nextHost!.reads(submitTo)).toEqual([]);
      await act(async () => {
        const again = composer.send(hook.result.current.sendChat, "empty-new", () => {});
        await nextHost!.drain(settle);
        await again;
      });
      const [again, ...more] = nextHost!.reads(submitTo);
      expect(more).toEqual([]);
      expect(again!.params).toMatchObject({
        sessionId: "empty-new",
        input: { text: "first message", attachments: [{ clientId: "picture" }] },
      });
      expect(again!.params.inputId).not.toBe(key.inputId);
      expect(composer.empty).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("a first message that arrived opens its own Session, also before the directory lists it", async () => {
    const { hook, first } = await draft();
    try {
      const { composer, left } = await firstMessage(hook, first);
      const next = await reconnect(
        first,
        [v3Row("empty-old", { projectId: unassignedSessionProject })],
        {
          capabilities: { sessionReplacement: 1 },
          answers: {
            "session-v2/sessions/list": ({ projectId }) => ({
              result: { hostId: v3HostId, projectId, directoryVersion: 1, sessions: [] },
            }),
          },
        },
      );
      await left;
      await act(async () => nextHost!.drain(settle));
      expect(next.sent.some((line) => JSON.parse(line).type === "session.create")).toBe(false);
      expect(hook.result.current.emptySessionReplacement).toBeUndefined();
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "empty-old",
        phase: "ready",
      });
      await act(async () => {
        const read = composer.verify(
          hook.result.current.checkDelivery,
          "session",
          "empty-old",
          () => {},
        );
        await nextHost!.drain(settle);
        await read;
      });
      expect(composer.empty).toBe(true);
      expect(nextHost!.reads(submitTo)).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test.each([
    [
      "its outcome is unknown",
      { sessionReplacement: 1 },
      (params: object) => ({ result: { ...params, status: "unknown" } }),
    ],
    ["the computer cannot rule out that it still arrives", {}, () => v3Revoked()],
  ])(
    "a first message is offered again only on request while %s",
    async (_name, capabilities, receipt) => {
      const { hook, first } = await draft();
      try {
        const { composer, drafts, left } = await firstMessage(hook, first);
        const next = await reconnect(first, [], {
          capabilities,
          answers: { [receiptOf]: receipt },
        });
        await left;
        const creations = () =>
          next.sent
            .map((line) => JSON.parse(line))
            .filter((event) => event.type === "session.create");
        expect(creations()).toEqual([]);
        expect(hook.result.current.emptySessionReplacement).toEqual({
          fromSessionId: "empty-old",
          status: "failed",
          unconfirmed: true,
        });
        expect(hook.result.current.notice).toBe(
          translate("zh", "mobile.notice.firstMessageUnconfirmed"),
        );
        expect(kept(composer)).toEqual(["first message", 1, true]);
        await act(async () => {
          hook.result.current.retryEmptySessionReplacement?.();
          await nextHost!.drain(settle);
        });
        expect(creations()).toHaveLength(1);
        expect((await replaced(hook, next)).unanswered).toBeUndefined();
        moveUnusedWorkDraft(drafts, "old", "new");
        expect(kept(composer)).toEqual(["first message", 1, false]);
      } finally {
        await hook.unmount();
      }
    },
  );

  test.each(["the directory lists it", "the person checks it"])(
    "a first message that arrives late still opens its own Session once %s",
    async (from) => {
      const { hook, first } = await draft();
      try {
        const { composer, left } = await firstMessage(hook, first);
        const next = await reconnect(first, [], { answers: { [receiptOf]: v3Revoked } });
        await left;
        expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
        const { answers } = nextHost!;
        nextHost!.rows = [v3Row("empty-old", { projectId: unassignedSessionProject })];
        answers[receiptOf] = (params) => ({
          result: { ...params, status: "accepted", turnId: "turn" },
        });
        const check = () =>
          composer.verify(hook.result.current.checkDelivery, "session", "empty-old", () => {});
        await act(async () => {
          if (from === "the directory lists it") hook.result.current.refreshSessions();
          else {
            answers["session-v2/sessions/list"] = ({ projectId }) => ({
              result: { hostId: v3HostId, projectId, directoryVersion: 1, sessions: [] },
            });
            void check();
          }
          await nextHost!.drain(settle);
        });
        expect(hook.result.current.emptySessionReplacement).toBeUndefined();
        expect(hook.result.current.workSessionRead.selection).toMatchObject({
          sessionId: "empty-old",
          phase: "ready",
        });
        await act(async () => {
          const read = check();
          await nextHost!.drain(settle);
          await read;
        });
        expect(composer.empty).toBe(true);
        expect(next.sent.some((line) => JSON.parse(line).type === "session.create")).toBe(false);
      } finally {
        await hook.unmount();
      }
    },
  );

  test("a first message that never left keeps its new Session unused", async () => {
    const { hook, first } = await draft();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("no network expected");
      },
      writable: true,
    });
    try {
      const composer = new MobileMessageDraft();
      composer.edit("first message");
      composer.addAttachments([
        {
          clientId: "picture",
          file: new File([new Uint8Array(256 * 1024 + 1)], "large.png", { type: "image/png" }),
        },
      ]);
      await act(async () => {
        const failed = composer.send(hook.result.current.sendChat, "empty-old", () => {});
        await settle();
        first.message({
          type: "attachment.upload.ready",
          clientId: "picture",
          uploadId: "a".repeat(32),
          putUrl: "/api/mobile/uploads/" + "a".repeat(32),
          expiresAt: Date.now() + 60_000,
        });
        await settle();
        await failed;
      });
      expect(kept(composer)).toEqual(["first message", 1, false]);
      const next = await reconnect(first);
      const drafts = new Map([["old", composer]]);
      expect((await replaced(hook, next)).unanswered).toBeUndefined();
      moveUnusedWorkDraft(drafts, "old", "new");
      expect([...drafts]).toEqual([["new", composer]]);
    } finally {
      restoreFetch();
      await hook.unmount();
    }
  });

  for (const evidence of ["uncertain-send", "directory"] as const) {
    test(`${evidence} retires empty proof and reconnect reads the registered session`, async () => {
      const { hook, first } = await draft();
      const restoreFetch = defineTestProperty(window, "fetch", {
        value: async () => {
          throw new Error("no network expected");
        },
        writable: true,
      });
      try {
        if (evidence === "uncertain-send") {
          let send!: Promise<boolean>;
          await act(async () => {
            send = hook.result.current.sendChat({ text: "fixture", attachments: [] });
            await settle();
          });
          const submit = first.sent
            .map((line) => JSON.parse(line))
            .findLast((event) => event.method === "session-v2/sessions/submitInput");
          await act(async () => {
            first.message({
              type: "session.v2.reply",
              requestId: submit.requestId,
              result: { receipt: { ...V3Host.scope(submit.params), status: "unknown" } },
            });
            await settle();
          });
          expect(await send).toBe(false);
        }
        // The new socket's directory lists the Session the Host registered.
        const row = v3Row("empty-old", { projectId: unassignedSessionProject });
        const next = await reconnect(first, [row]);
        await act(async () => nextHost!.drain(settle));
        const events = next.sent.map((line) => JSON.parse(line));
        expect(events.some((event) => event.type === "session.create")).toBe(false);
        expect(events.some((event) => event.type === "chat.send")).toBe(false);
        const opened = events.filter((event) => event.method === "session-v2/sessions/open");
        expect(new Set(opened.map((event) => event.params.sessionId))).toEqual(
          new Set(["empty-old"]),
        );
        expect(hook.result.current.activeSessionId).toBe("empty-old");
        expect(hook.result.current.emptySessionReplacement).toBeUndefined();
        expect(hook.result.current.workSessionRead.selection).toMatchObject({
          sessionId: "empty-old",
          phase: "ready",
        });
      } finally {
        restoreFetch();
        await hook.unmount();
      }
    });
  }
});

describe("empty draft replacement authority", () => {
  const hostId = v3HostId;
  const root = { projectId: "work", rootId: "root", cwd: "/fixture/root" };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const auth = {
    type: "auth.ok",
    device: { id: "device-1" },
    sessionReadHostId: hostId,
    workAttachmentUploads: 1,
  };
  const listMethod = "session-v2/sessions/list";
  const openMethod = "session-v2/sessions/open";
  const original = (projectId = root.projectId, cwd = root.cwd) =>
    v3Row("old", { projectId, root: cwd });
  const frames = (ws: FakeWebSocket) => ws.sent.map((line) => JSON.parse(line));
  const creates = (ws: FakeWebSocket) => frames(ws).filter(({ type }) => type === "session.create");
  const inputFrames = (ws: FakeWebSocket) =>
    frames(ws).filter(
      ({ method }) =>
        method === "session-v2/sessions/submitInput" || method?.includes("prepareAttachments"),
    );
  const hosts = new Map<FakeWebSocket, V3Host>();
  /** A Host whose work directory and Session opens wait for the test. */
  function hostFor(ws: FakeWebSocket, park: boolean) {
    const host = new V3Host(ws);
    host.projects = [
      { projectId: root.projectId, name: "Work" },
      { projectId: "other", name: "Other" },
    ];
    if (park) {
      const list = host.answers[listMethod]!;
      host.answers[listMethod] = (params, frame) =>
        params.projectId === root.projectId ? undefined : list(params, frame);
      host.answers[openMethod] = () => undefined;
    }
    hosts.set(ws, host);
    return host;
  }
  /** The latest pending read of the work directory: the replacement's registration check. */
  const probe = (ws: FakeWebSocket) =>
    hosts
      .get(ws)!
      .pending(listMethod)
      .findLast((frame) => frame.params.projectId === root.projectId);
  /**
   * Answer the work directory until the phone stops reading it, with every
   * other read it sends meanwhile; `listed` says the Host registered "old".
   */
  const directory = async (ws: FakeWebSocket, listed: boolean | "error") => {
    const host = hosts.get(ws)!;
    await host.drain(settle);
    for (let round = 0; round < 6 && probe(ws); round++) {
      for (const frame of host.pending(listMethod))
        if (frame.params.projectId === root.projectId)
          host.reply(
            frame,
            listed === "error"
              ? v3Error(-32603, "unavailable")
              : {
                  result: {
                    hostId,
                    projectId: root.projectId,
                    directoryVersion: 1,
                    sessions: listed ? [original()] : [],
                  },
                },
          );
      await host.drain(settle);
    }
  };
  const currentOpen = (ws: FakeWebSocket) =>
    hosts
      .get(ws)!
      .pending(openMethod)
      .findLast((frame) => frame.params.sessionId === "old")!;
  const answer = (ws: FakeWebSocket, frame: V3Frame, payload: V3Payload) =>
    hosts.get(ws)!.reply(frame, payload);
  async function openAndNegotiate(ws: FakeWebSocket, event = auth) {
    const host = hostFor(ws, true);
    ws.open();
    ws.message(event);
    await host.drain(settle);
  }
  async function reconnect(event = auth) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    const firstHost = hostFor(first, false);
    await act(async () => {
      first.open();
      first.message(auth);
      await firstHost.drain(settle);
      expect(hook.result.current.newSession({ projectId: root.projectId })).toBe(true);
      first.message({
        type: "chat.accepted",
        clientRequestId: creates(first)[0].clientRequestId,
        sessionId: "old",
        ...root,
      });
      await settle();
    });
    await act(async () => {
      first.close();
      window.dispatchEvent(new Event("online"));
      await settle();
    });
    const next = FakeWebSocket.instances.at(-1)!;
    expect(next).not.toBe(first);
    await act(async () => {
      await openAndNegotiate(next, event);
    });
    return { hook, next };
  }
  /** The directory misses "old", a replacement starts, then the Host proves "old" registered. */
  async function interruptReplacement(next: FakeWebSocket, refresh: () => void) {
    await act(async () => {
      expect(probe(next)).toBeDefined();
      await directory(next, false);
      await settle();
      expect(creates(next)).toHaveLength(1);
      refresh();
      await directory(next, true);
      await settle();
    });
    return currentOpen(next);
  }
  async function grant(
    ws: FakeWebSocket,
    frame: V3Frame,
    cwd = root.cwd,
    projectId = root.projectId,
  ) {
    await act(async () => {
      answer(ws, frame, v3Opened(original(projectId, cwd)));
      await hosts.get(ws)!.drain(settle);
    });
  }

  for (const change of ["manual reload", "authentication after denial"] as const) {
    test(`the original draft scope survives ${change}`, async () => {
      const { hook, next } = await reconnect();
      const key = hook.result.current.workSessionRead?.draftTarget?.key;
      try {
        const restore = await interruptReplacement(next, hook.result.current.refreshSessions);
        expect(key).toBeDefined();
        // The Host now reports the same ID registered under another project.
        await act(async () => {
          answer(next, restore, v3Opened(original("other", "/elsewhere")));
          await settle();
        });
        expect(hook.result.current.workSessionRead?.selection?.phase).not.toBe("ready");
        let latest = next;
        await act(async () => {
          if (change === "manual reload") {
            hook.result.current.reloadHistory();
            await hosts.get(next)!.drain(settle);
            const again = currentOpen(next);
            if (again) answer(next, again, v3Opened(original("other", "/elsewhere")));
          } else {
            next.close();
            window.dispatchEvent(new Event("online"));
            await settle();
            latest = FakeWebSocket.instances.at(-1)!;
            await openAndNegotiate(latest);
            const retry = currentOpen(latest);
            expect(retry.params).toMatchObject({ hostId, sessionId: "old" });
            expect(retry.requestId).not.toBe(restore.requestId);
            answer(latest, retry, v3Opened(original(root.projectId, "/different-root")));
          }
          await settle();
          expect(
            await hook.result.current.sendChat({
              text: "original draft",
              attachments: [],
              expectedSessionId: "old",
              expectedDraftKey: key,
            }),
          ).toBe(false);
        });
        expect(hook.result.current.workSessionRead?.draftTarget?.key).toBe(key);
        expect(hook.result.current.workSessionRead?.selection?.phase).not.toBe("ready");
        expect(FakeWebSocket.instances.flatMap(inputFrames)).toEqual([]);
        expect(
          FakeWebSocket.instances.flatMap(frames).filter(({ type }) => type === "session.select"),
        ).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const point of ["ticket", "upload"] as const) {
    test(`attachment ${point} from the original scope cannot follow a same-ID reselect`, async () => {
      const { hook, next } = await reconnect();
      const putUrls: string[] = [];
      let finishUpload!: (response: Response) => void;
      const restoreFetch = defineTestProperty(window, "fetch", {
        value: (url: string) => {
          putUrls.push(url);
          return new Promise<Response>((resolve) => {
            finishUpload = resolve;
          });
        },
        writable: true,
      });
      try {
        await grant(next, await interruptReplacement(next, hook.result.current.refreshSessions));
        const key = hook.result.current.workSessionRead?.draftTarget?.key;
        expect(key).toBeDefined();
        hosts.get(next)!.answers[mobilePrepareInputAttachments] = () => undefined;
        const attachments = [
          {
            clientId: "scope-image",
            file: new File([new Uint8Array(256 * 1024 + 1)], "scope.png", { type: "image/png" }),
          },
        ];
        let send!: Promise<boolean>;
        await act(async () => {
          send = hook.result.current.sendChat({
            text: "a draft with a ticket",
            attachments,
            expectedSessionId: "old",
            expectedDraftKey: key,
          });
          await settle();
        });
        const [prepare] = inputFrames(next);
        expect(prepare.params).toMatchObject({ sessionId: "old", projectId: root.projectId });
        const uploadId = "a".repeat(32);
        const putUrl = `/api/mobile/uploads/${uploadId}`;
        const ticket = {
          result: [{ clientId: "scope-image", uploadId, putUrl, expiresAt: Date.now() + 60_000 }],
        };
        if (point === "upload") {
          await act(async () => {
            answer(next, prepare, ticket);
            await settle();
          });
          expect(putUrls).toEqual([putUrl]);
        }
        // Reselecting the same ID starts a new selection; the old input scope ends.
        await act(async () => {
          hook.result.current.selectSession("old");
          await hosts.get(next)!.drain(settle);
        });
        await act(async () => {
          if (point === "ticket") answer(next, prepare, ticket);
          else finishUpload(new Response(null, { status: 201 }));
          expect(await send).toBe(false);
        });
        expect(inputFrames(next)).toEqual([prepare]);
        expect(putUrls).toEqual(point === "ticket" ? [] : [putUrl]);
      } finally {
        restoreFetch();
        await hook.unmount();
      }
    });
  }

  test("navigation while checking an input receipt ends the old send before preparing attachments", async () => {
    const { hook, next } = await reconnect();
    try {
      await grant(next, await interruptReplacement(next, hook.result.current.refreshSessions));
      let send!: Promise<boolean>;
      await act(async () => {
        const app = hook.result.current;
        send = app.sendChat({
          text: "original draft",
          expectedSessionId: "old",
          attachments: [
            {
              clientId: "held",
              file: new File([new Uint8Array(256 * 1024 + 1)], "held.png", { type: "image/png" }),
            },
          ],
        });
        app.selectSession("old");
        await hosts.get(next)!.drain(settle);
      });
      expect(await send).toBe(false);
      expect(inputFrames(next)).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  for (const [label, event] of [
    ["another device", { ...auth, device: { id: "another-device" } }],
    ["another Host", { ...auth, sessionReadHostId: "00000000-0000-4000-8000-000000000002" }],
  ] as const) {
    test(`does not acquire a replacement on ${label}`, async () => {
      const { hook, next } = await reconnect(event);
      try {
        expect(hook.result.current.emptySessionReplacement).toBeUndefined();
        expect(creates(next)).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const notification of ["directory", "refreshed directory"]) {
    test(`restores the registered original after ${notification} interrupts replacement`, async () => {
      const { hook, next } = await reconnect();
      try {
        if (notification === "refreshed directory") {
          await act(async () => {
            await directory(next, false);
            await settle();
          });
          expect(creates(next)).toHaveLength(1);
        }
        const replacement = creates(next)[0];
        await act(async () => {
          if (replacement) hook.result.current.refreshSessions();
          await directory(next, true);
          if (replacement)
            next.message({
              type: "chat.accepted",
              clientRequestId: replacement.clientRequestId,
              sessionId: "late",
              ...root,
            });
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("old");
        expect(hook.result.current.emptySessionReplacement).toBeUndefined();
        expect(hook.result.current.workSessionRead?.selection).toMatchObject({
          sessionId: "old",
          phase: "loading",
        });
        expect(creates(next)).toHaveLength(replacement ? 1 : 0);
        const restore = currentOpen(next);
        expect(restore.params).toMatchObject({ hostId, sessionId: "old" });
        await grant(next, restore);
        expect(hook.result.current.workSessionRead?.selection?.phase).toBe("ready");
        expect(
          frames(next)
            .filter((event) => event.type === "session.select")
            .map((event) => event.sessionId),
        ).toEqual(["old"]);
        expect(
          frames(next).filter((event) => event.method === "session-v2/sessions/submitInput"),
        ).toEqual([]);
        // The draft created before the reconnect still sends, only to the original scope.
        const key = hook.result.current.workSessionRead?.draftTarget?.key;
        expect(key).toBeDefined();
        await act(async () => {
          const send = hook.result.current.sendChat({
            text: "original draft",
            attachments: [],
            expectedSessionId: "old",
            expectedDraftKey: key,
          });
          await hosts.get(next)!.drain(settle);
          expect(await send).toBe(true);
        });
        expect(inputFrames(next).map((frame) => frame.params)).toMatchObject([
          { sessionId: "old", projectId: root.projectId, input: { text: "original draft" } },
        ]);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const [label, payload] of [
    ["different project", v3Opened(original("other", root.cwd))],
    ["different root", v3Opened(original(root.projectId, "/fixture/other-root"))],
    ["revoked access", v3Revoked()],
  ] as const) {
    test(`registered original recovery rejects ${label}`, async () => {
      const { hook, next } = await reconnect();
      try {
        const restore = await interruptReplacement(next, hook.result.current.refreshSessions);
        await act(async () => {
          answer(next, restore, payload);
          await settle();
        });
        expect(["denied", "unregistered"]).toContain(
          hook.result.current.workSessionRead?.selection?.phase,
        );
        expect(await hook.result.current.sendChat({ text: "stays local", attachments: [] })).toBe(
          false,
        );
        expect(
          frames(next).filter(
            ({ type, method }) =>
              type === "session.select" ||
              type === "chat.send" ||
              method === "session-v2/sessions/submitInput",
          ),
        ).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const action of [
    "back",
    "different project",
    "A/B/A",
    "room",
    "new creation",
    "new connection",
  ]) {
    test(`registered original recovery cannot reselect after ${action}`, async () => {
      const { hook, next } = await reconnect();
      try {
        const restore = await interruptReplacement(next, hook.result.current.refreshSessions);
        await act(async () => {
          const app = hook.result.current;
          if (action === "back") app.cancelPendingCreation?.();
          if (action === "different project") app.selectProject("/fixture/elsewhere");
          if (action === "A/B/A") {
            app.selectSession("other");
            app.selectSession("old");
          }
          if (action === "room") app.openCcSession("room-thread", root.cwd);
          if (action === "new creation")
            expect(app.newSession({ projectId: root.projectId })).toBe(true);
          if (action === "new connection") {
            next.close();
            window.dispatchEvent(new Event("online"));
            await settle();
            const latest = FakeWebSocket.instances.at(-1)!;
            expect(latest).not.toBe(next);
            await openAndNegotiate(latest);
          }
          answer(next, restore, v3Opened(original()));
          next.message({
            type: "chat.accepted",
            clientRequestId: creates(next)[0].clientRequestId,
            sessionId: "late",
            ...root,
          });
          await settle();
        });
        expect(hook.result.current.activeSessionId).not.toBe("late");
        expect(
          frames(next).filter(
            ({ type, method }) =>
              type === "session.select" || method === "session-v2/sessions/submitInput",
          ),
        ).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const route of ["listed", "unlisted"] as const) {
    test(`checks the old grant before replacement and fences the root (${route})`, async () => {
      const { hook, next } = await reconnect();
      try {
        expect(creates(next)).toEqual([]);
        expect(probe(next)).toBeDefined();
        await act(async () => {
          await directory(next, route === "listed");
          await settle();
        });
        if (route === "listed") {
          expect(hook.result.current.emptySessionReplacement).toBeUndefined();
          expect(creates(next)).toEqual([]);
        } else {
          const replacement = creates(next)[0];
          expect(replacement).toMatchObject({ projectId: root.projectId, rootId: root.rootId });
          await act(async () => {
            next.message({
              type: "chat.accepted",
              clientRequestId: replacement.clientRequestId,
              sessionId: "wrong",
              ...root,
              rootId: "other-root",
            });
            await settle();
          });
          expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
        }
        expect(hook.result.current.activeSessionId).toBe("old");
        expect(
          frames(next).filter(
            ({ method, type }) =>
              method === "session-v2/sessions/submitInput" || type === "chat.send",
          ),
        ).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });
  }

  test("a failed replacement can retry on the same root, and a later renewal uses the acknowledged new ID", async () => {
    const { hook, next } = await reconnect();
    try {
      await act(async () => {
        await directory(next, false);
        await settle();
      });
      const failed = creates(next)[0];
      await act(async () => {
        next.message({
          type: "error",
          clientRequestId: failed.clientRequestId,
          message: "fixture rejects create",
        });
        await settle();
      });
      expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
      await act(async () => {
        hook.result.current.retryEmptySessionReplacement?.();
        await settle();
        await directory(next, false);
        await settle();
      });
      const retry = creates(next)[1];
      expect(retry.clientRequestId).not.toBe(failed.clientRequestId);
      await act(async () => {
        next.message({
          type: "chat.accepted",
          clientRequestId: failed.clientRequestId,
          sessionId: "late",
          ...root,
        });
        next.message({
          type: "chat.accepted",
          clientRequestId: retry.clientRequestId,
          sessionId: "middle",
          ...root,
        });
        await settle();
      });
      expect(hook.result.current.emptySessionReplacement).toEqual({
        fromSessionId: "old",
        toSessionId: "middle",
        status: "complete",
      });
      await act(async () => {
        next.close();
        window.dispatchEvent(new Event("online"));
        await settle();
      });
      const latest = FakeWebSocket.instances.at(-1)!;
      expect(latest).not.toBe(next);
      await act(async () => {
        await openAndNegotiate(latest);
        await settle();
      });
      expect(creates(latest)).toEqual([]);
      await act(async () => {
        await directory(latest, false);
        await settle();
        latest.message({
          type: "chat.accepted",
          clientRequestId: creates(latest)[0].clientRequestId,
          sessionId: "latest",
          ...root,
        });
        await settle();
      });
      expect(hook.result.current.activeSessionId).toBe("latest");
      expect(hook.result.current.emptySessionReplacement).toEqual({
        fromSessionId: "middle",
        toSessionId: "latest",
        status: "complete",
      });
      expect(
        FakeWebSocket.instances
          .flatMap(frames)
          .filter(({ method }) => method === "session-v2/sessions/submitInput"),
      ).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  for (const gesture of ["back", "select A/B/A", "directory unavailable"] as const) {
    test(`does not migrate on a delayed probe after ${gesture}`, async () => {
      const { hook, next } = await reconnect();
      try {
        const outstanding = probe(next);
        await act(async () => {
          if (gesture === "back") hook.result.current.cancelPendingCreation?.();
          if (gesture === "select A/B/A") {
            next.message({
              type: "room.projects.ok",
              projects: [
                { id: "work", name: "Same project name", path: root.cwd },
                { id: "other-work", name: "Same project name", path: "/fixture/other" },
              ],
            });
            hook.result.current.selectSession("old");
            hook.result.current.selectProject("/fixture/other");
            hook.result.current.selectSession("other");
            hook.result.current.selectProject(root.cwd);
            hook.result.current.selectSession("old");
          }
          expect(outstanding).toBeDefined();
          await directory(next, gesture === "directory unavailable" ? "error" : false);
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("old");
        expect(hook.result.current.emptySessionReplacement?.status).toBe(
          gesture === "directory unavailable" ? "failed" : undefined,
        );
        expect(creates(next)).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });
  }
});

describe("useRemoteApp project V2 session creation", () => {
  test("permission edits while creation awaits acceptance target only the new session and resist the initial echo", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const host = new V3Host(ws);
    host.projects.push({ projectId: unassignedSessionProject, name: "Unassigned" });
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      await host.drain(settle);
    });
    await act(async () => {
      hook.result.current.setPermissionMode("bypassPermissions");
      hook.result.current.newSession({ projectId: null });
      await flushMicrotasks();
    });
    const create = sent().findLast((event) => event.type === "session.create");
    const previous = sent().filter((event) => event.type === "permission.setMode").length;
    await act(async () => {
      hook.result.current.setPermissionMode("default");
      await flushMicrotasks();
    });
    expect(sent().filter((event) => event.type === "permission.setMode")).toHaveLength(previous);
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        clientRequestId: create.clientRequestId,
        sessionId: "new",
        projectId: null,
        cwd: null,
      });
      ws.message({ type: "permission.mode", sessionId: "new", mode: "bypassPermissions" });
      await flushMicrotasks();
    });
    expect(sent().findLast((event) => event.type === "permission.setMode")).toEqual({
      type: "permission.setMode",
      sessionId: "new",
      mode: "default",
    });
    expect(hook.result.current.permissionMode).toBe("default");
    await act(async () => {
      ws.message({ type: "permission.mode", sessionId: "new", mode: "default" });
      ws.message({ type: "permission.mode", sessionId: "new", mode: "acceptEdits" });
      await flushMicrotasks();
    });
    expect(hook.result.current.permissionMode).toBe("acceptEdits");
    await hook.unmount();
  });

  for (const previousSession of [false, true]) {
    test(`pins the displayed default into creation and first send (previous CC session: ${previousSession})`, async () => {
      setupBrowser();
      const hook = await renderHook(() => useRemoteApp());
      const ws = FakeWebSocket.instances[0]!;
      const sent = () => ws.sent.map((line) => JSON.parse(line));
      const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
      const host = new V3Host(ws);
      host.projects.push({ projectId: unassignedSessionProject, name: "Unassigned" });
      host.rows = [v3Row("completed-claude", { runtime: "claude-code" })];
      const restoreFetch = defineTestProperty(window, "fetch", {
        value: async () => {
          throw new Error("no network expected");
        },
        writable: true,
      });
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
        });
        await host.drain(settle);
      });
      if (previousSession) {
        await act(async () => {
          hook.result.current.selectSession("completed-claude");
          ws.message({
            type: "permission.mode",
            sessionId: "completed-claude",
            mode: "bypassPermissions",
          });
          await flushMicrotasks();
        });
      }
      await act(async () => {
        if (previousSession) hook.result.current.setPermissionMode("default");
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      const create = sent().findLast((event) => event.type === "session.create");
      expect(create.permissionMode).toBe("default");
      await act(async () => {
        // A reply for the previous selection must not alter the new draft.
        ws.message({
          type: "permission.mode",
          sessionId: "completed-claude",
          mode: "bypassPermissions",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.permissionMode).toBe("default");
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "new-canonical",
          projectId: null,
          cwd: null,
        });
        await host.drain(settle);
      });
      let accepted!: Promise<boolean>;
      await act(async () => {
        accepted = hook.result.current.sendChat({
          text: "fixture",
          attachments: [],
          modelKey: previousSession ? "codex/gpt-test" : "claude-code/haiku-test",
        });
        await flushMicrotasks();
      });
      // The first input goes to the created Session through Session v3 with the pinned mode.
      await act(async () => host.drain(settle));
      const [submit] = host.reads("session-v2/sessions/submitInput");
      expect(submit!.params.sessionId).toBe("new-canonical");
      expect(submit!.params.input.permissionMode).toBe("default");
      expect(await accepted).toBe(true);
      expect(sent().some((event) => event.type === "chat.send")).toBe(false);
      await hook.unmount();
      restoreFetch();
    });
  }

  test("sends stable project/root ids and follows a make-primary projection by project id", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;

    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      ws.message({
        type: "room.projects.ok",
        projects: [
          {
            id: "project-1",
            path: "/primary-old",
            name: "multi-root",
            primaryRootId: "root-old",
            roots: [
              { id: "root-old", path: "/primary-old", name: "old", role: "primary" },
              { id: "root-new", path: "/primary-new", name: "new", role: "secondary" },
            ],
          },
        ],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("project-1");
      hook.result.current.newSession({ projectId: "project-1", rootId: "root-new" });
      await flushMicrotasks();
    });
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: "session.create",
      clientRequestId: expect.any(String),
      permissionMode: "default",
      projectId: "project-1",
      rootId: "root-new",
    });
    expect(hook.result.current.activeProjectId).toBe("project-1");
    expect(hook.result.current.activeProjectCwd).toBe("/primary-old");

    await act(async () => {
      ws.message({
        type: "room.projects.ok",
        projects: [
          {
            id: "project-1",
            path: "/primary-new",
            name: "multi-root",
            primaryRootId: "root-new",
            roots: [
              { id: "root-old", path: "/primary-old", name: "old", role: "secondary" },
              { id: "root-new", path: "/primary-new", name: "new", role: "primary" },
            ],
          },
        ],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeProjectId).toBe("project-1");
    expect(hook.result.current.activeProjectCwd).toBe("/primary-new");

    await hook.unmount();
  });

  test("uses an explicit V2 no-repo target", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      hook.result.current.newSession({ projectId: null });
      await flushMicrotasks();
    });
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: "session.create",
      clientRequestId: expect.any(String),
      permissionMode: "default",
      projectId: null,
    });
    await hook.unmount();
  });
});

describe("useRemoteApp model questions", () => {
  test("a legacy host's internal requests leave only genuine decisions on the phone", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        for (const toolName of [
          "__workspace_action__",
          "__browser_action__",
          "__credential_action__",
          "__ask_user__",
          "Edit",
        ]) {
          ws.message({
            method: "agent/approvalRequest",
            params: { sessionId: "s1", requestId: toolName, request: { toolName, args: {} } },
          });
        }
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((item) => item.toolName)).toEqual([
        "__ask_user__",
        "Edit",
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("an MCP tool goes by the names of its server and the tool there", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const mcp = { server: "微信", tool: "send" };
    const request = { toolName: "mcp____send_1a2b3c4d", mcp, args: {} };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({
          method: "agent/approvalRequest",
          params: { sessionId: "s1", requestId: "r1", request },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]?.toolName).toBe("微信 · send");
    } finally {
      await hook.unmount();
    }
  });

  test("tool choices remain arguments and never substitute for an approval", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "phone", name: "Phone" } });
        ws.message({
          method: "agent/approvalRequest",
          params: {
            sessionId: "s1",
            requestId: "tool",
            request: {
              toolName: "InstallCapability",
              args: { command: "npx", args: ["demo-package"], options: ["default"], env: { KEY: "private-value" } },
              description: "Install helper",
            },
          },
        });
        await flushMicrotasks();
      });
      const card = hook.result.current.approvals[0]!;
      expect(card.options).toBeUndefined();
      expect(card.parameters).toContain("demo-package");
      expect(card.parameters).toContain("default");
      expect(card.parameters).toContain("KEY");
      expect(JSON.stringify(card)).not.toContain("private-value");
    } finally {
      await hook.unmount();
    }
  });

  test("a model question exposes Skip/default, keeps waiting on its route and updates in place", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const route = { sessionId: "s1", requestId: "m1", connectionId: "worker", generation: 2 };
    const request = {
      toolName: "__ask_user__",
      description: "哪里的样式奇怪？",
      args: {
        question: "哪里的样式奇怪？",
        skippable: true,
        keepWaitable: true,
        options: [
          { label: "工作台画布", description: "canvas" },
          { label: "对照审阅页", description: "review", recommended: true },
        ],
      },
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({
          method: "agent/approvalRequest",
          params: { ...route, expiresAt: Date.now() + 120_000, request },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]).toMatchObject({
        ...route,
        skippable: true,
        keepWaitable: true,
        recommended: "对照审阅页",
      });
      let keeping: Promise<void> | undefined;
      await act(async () => {
        keeping = hook.result.current.keepWaitingApproval("m1");
        await flushMicrotasks();
      });
      expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: "approval.keepWaiting",
        approvalId: "m1",
        sessionId: "s1",
        connectionId: "worker",
        generation: 2,
      });
      // A different conversation can reuse the request ID without acknowledging this one.
      let confirmed = false;
      void keeping!.then(() => {
        confirmed = true;
      });
      await act(async () => {
        ws.message({
          method: "agent/approvalRequest",
          params: { ...route, sessionId: "s2", request },
        });
        await flushMicrotasks();
      });
      expect(confirmed).toBe(false);
      // Core republishes the same request without a deadline.
      const { keepWaitable: _k, ...kept } = request.args;
      await act(async () => {
        ws.message({
          method: "agent/approvalRequest",
          params: { ...route, request: { ...request, args: kept } },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toHaveLength(1);
      expect(hook.result.current.approvals[0]!.expiresAt).toBeUndefined();
      expect(hook.result.current.approvals[0]!.keepWaitable).toBeUndefined();
      await keeping;
      // A team lookup already in flight can replay the earlier timed copy.
      await act(async () => {
        ws.message({
          method: "agent/approvalRequest",
          params: { ...route, expiresAt: Date.now() + 120_000, request },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]!.expiresAt).toBeUndefined();
      expect(hook.result.current.approvals[0]!.keepWaitable).toBeUndefined();
      // A new worker generation may ask again with the same request id.
      await act(async () => {
        ws.message({
          method: "agent/approvalRequest",
          params: { ...route, generation: 3, expiresAt: Date.now() + 120_000, request },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]!.keepWaitable).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("a failed keep-waiting rejects without treating the question as a lost answer", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const route = { sessionId: "s1", requestId: "m1", connectionId: "worker", generation: 2 };
    const request = {
      toolName: "__ask_user__",
      args: {
        question: "哪一个？",
        skippable: true,
        keepWaitable: true,
        multiSelect: true,
        options: [
          { label: "甲", description: "", recommended: true },
          { label: "乙", description: "" },
          { label: "丙", description: "", recommended: true },
        ],
      },
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({
          method: "agent/approvalRequest",
          params: { ...route, expiresAt: Date.now() + 120_000, request },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]).toMatchObject({
        recommended: "甲, 丙",
        recommendedOptions: ["甲", "丙"],
      });
      let outcome: Promise<unknown> | undefined;
      await act(async () => {
        outcome = hook.result.current.keepWaitingApproval("m1").then(
          () => "kept",
          (error: Error) => error.message,
        );
        await flushMicrotasks();
      });
      const sentBefore = ws.sent.length;
      await act(async () => {
        ws.message({ type: "error", keepWaitingApprovalId: "m1", message: "closed" });
        await flushMicrotasks();
      });
      expect(await outcome).toBe("closed");
      // The question is untouched: still pending, and no replay was requested.
      expect(hook.result.current.approvals).toHaveLength(1);
      expect(ws.sent.length).toBe(sentBefore);
    } finally {
      await hook.unmount();
    }
  });
});

describe("useRemoteApp approval replay", () => {
  test("phone answers preserve the exact worker route and another device's resolution retires its card", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const route = {
      sessionId: "s1",
      requestId: "credential",
      connectionId: "worker",
      generation: 2,
    };
    const question = {
      method: "agent/approvalRequest",
      params: {
        ...route,
        expiresAt: Date.now() + 600_000,
        request: {
          toolName: "__ask_user__",
          description: "是否使用 Bilibili 登录凭据？",
          args: {
            options: [{ label: "允许本次" }, { label: "本会话都允许" }, { label: "拒绝" }],
            optionsOnly: true,
          },
        },
      },
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message(question);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]).toMatchObject({
        ...route,
        expiresAt: question.params.expiresAt,
        options: ["允许本次", "本会话都允许", "拒绝"],
        optionsOnly: true,
      });
      await act(async () => {
        // Selected history can arrive after the Host restored its live pending
        // request. An older completed turn must not erase that confirmation.
        ws.message({
          type: "session.snapshot",
          sessionId: "s1",
          nextSeq: 2,
          entries: [{ seq: 1, event: { type: "turn_complete", reason: "completed" } }],
        });
        // A late reply from a previous worker cannot remove this question.
        ws.message({ method: "agent/approvalResolved", params: { ...route, generation: 1 } });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toHaveLength(1);
      await act(async () => {
        hook.result.current.respondApproval("credential", "approve", { answer: "本会话都允许" });
        await flushMicrotasks();
      });
      expect(ws.sent.map((line) => JSON.parse(line))).toContainEqual({
        type: "approval.respond",
        sessionId: "s1",
        approvalId: "credential",
        connectionId: "worker",
        generation: 2,
        decision: "approve",
        answer: "本会话都允许",
      });
      await act(async () => {
        ws.message({
          type: "error", approvalId: "credential", message: "Expired",
          approvalRoute: { sessionId: "s1", connectionId: "worker", generation: 1, status: "stale" },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toMatchObject([{ generation: 2, submitted: true }]);
      await act(async () => {
        ws.message({ method: "agent/approvalResolved", params: { ...route, approved: true } });
        ws.message(question);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("Host-stamped deadlines survive a phone clock fifteen minutes ahead and reconnect", async () => {
    setupBrowser();
    const hostNow = Date.now();
    let phoneNow = hostNow + 900_000;
    const clock = spyOn(Date, "now").mockImplementation(() => phoneNow);
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    const question = {
      method: "agent/approvalRequest",
      serverTime: hostNow,
      params: {
        sessionId: "s1",
        requestId: "skewed",
        expiresAt: hostNow + 600_000,
        request: { toolName: "Read", args: {} },
      },
    };
    try {
      await act(async () => {
        first.open();
        first.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        first.message(question);
        await flushMicrotasks();
      });
      const expected = phoneNow + 600_000;
      expect(hook.result.current.approvals[0]?.expiresAt).toBe(expected);
      await act(async () => {
        first.close();
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      phoneNow += 60_000;
      const next = FakeWebSocket.instances.at(-1)!;
      await act(async () => {
        next.open();
        next.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        next.message({ ...question, serverTime: hostNow + 60_000 });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]?.expiresAt).toBe(expected);
      await act(async () => {
        hook.result.current.respondApproval("skewed", "approve");
        await flushMicrotasks();
      });
      expect(
        next.sent
          .map((line) => JSON.parse(line))
          .some((event) => event.type === "approval.respond"),
      ).toBe(true);
    } finally {
      await hook.unmount();
      clock.mockRestore();
    }
  });

  test("reconnecting never extends a confirmation deadline and expiration removes its response authority", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    const expiresAt = Date.now() + 600_000;
    const question = {
      method: "agent/approvalRequest",
      params: {
        sessionId: "s1",
        requestId: "credential",
        connectionId: "worker",
        generation: 2,
        expiresAt,
        request: {
          toolName: "__ask_user__",
          description: "Use credential?",
          args: { options: ["Allow", "Deny"], optionsOnly: true },
        },
      },
    };
    const clock = spyOn(Date, "now");
    try {
      await act(async () => {
        first.open();
        first.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        first.message(question);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]?.expiresAt).toBe(expiresAt);
      await act(async () => {
        first.close();
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      // The card stays readable, but answering it needs the Host again.
      expect(hook.result.current.approvals).toMatchObject([
        { requestId: "credential", offline: true, expiresAt },
      ]);
      const next = FakeWebSocket.instances.at(-1)!;
      expect(next).not.toBe(first);
      await act(async () => {
        hook.result.current.respondApproval("credential", "approve", { answer: "Allow" });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toHaveLength(1);
      await act(async () => {
        next.open();
        next.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        next.message(question);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toHaveLength(1);
      expect(hook.result.current.approvals[0]?.offline).toBeUndefined();
      expect(hook.result.current.approvals[0]?.expiresAt).toBe(expiresAt);
      clock.mockReturnValue(expiresAt);
      await act(async () => {
        hook.result.current.respondApproval("credential", "approve", { answer: "Allow" });
        next.message(question);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
      expect(
        next.sent
          .map((line) => JSON.parse(line))
          .some((event) => event.type === "approval.respond"),
      ).toBe(false);
    } finally {
      clock.mockRestore();
      await hook.unmount();
    }
  });

  test("the worker deadline clears an idle phone's confirmation without user input", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const now = Date.now();
    const expiresAt = now + 600_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const originalSet = globalThis.setTimeout;
    const expiryTimers: Array<{ handle: ReturnType<typeof setTimeout>; fire: () => void }> = [];
    const restoreSet = defineTestProperty(globalThis, "setTimeout", {
      value: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        const handle = originalSet(callback, delay, ...args);
        if (delay === expiresAt - now) expiryTimers.push({ handle, fire: () => callback(...args) });
        return handle;
      },
      writable: true,
    });
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({
          method: "agent/approvalRequest",
          params: {
            sessionId: "s1",
            requestId: "short-lived",
            expiresAt,
            request: {
              toolName: "__ask_user__",
              description: "Use credential?",
              args: { options: ["Allow"] },
            },
          },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toHaveLength(1);
      // A re-render may reschedule (the effect clears its previous timer); the
      // live one is the last. Fire it at the worker deadline. A 40ms timeout
      // followed by a 60ms sleep raced the loaded CI event loop.
      expect(expiryTimers.length).toBeGreaterThan(0);
      const live = expiryTimers.at(-1)!;
      clock.mockReturnValue(expiresAt);
      await act(async () => {
        for (const timer of expiryTimers) clearTimeout(timer.handle);
        live.fire();
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
      expect(
        ws.sent.map((line) => JSON.parse(line)).some((event) => event.type === "approval.respond"),
      ).toBe(false);
      // A different device chose to keep waiting while this phone was offline.
      await act(async () => {
        ws.message({
          method: "agent/approvalRequest",
          params: {
            sessionId: "s1",
            requestId: "short-lived",
            request: {
              toolName: "__ask_user__",
              description: "Use credential?",
              args: { options: ["Allow"] },
            },
          },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["short-lived"]);
    } finally {
      for (const timer of expiryTimers) clearTimeout(timer.handle);
      restoreSet();
      clock.mockRestore();
      await hook.unmount();
    }
  });

  // Raw stream notifications cannot settle approval requests.
  for (const source of ["raw"] as const) {
    test(`keeps asynchronous questions across ${source} terminal events and acknowledges a late answer`, async () => {
      setupBrowser();
      const hook = await renderHook(() => useRemoteApp());
      const ws = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
      await act(async () => {
        for (const [requestId, toolName, asynchronous] of [
          ["ask-later", "__ask_user__", true],
          ["ask-now", "__ask_user__", false],
          ["ordinary", "Write", true],
        ]) {
          ws.message({
            jsonrpc: "2.0",
            method: "agent/approvalRequest",
            params: {
              sessionId: "s1",
              requestId,
              request: {
                toolName,
                description: "Pick a theme",
                args: { question: "Pick a theme", asynchronous },
                riskLevel: "low",
              },
            },
          });
        }
        const event = { type: "turn_complete", reason: "completed" };
        ws.message({ method: "agent/streamEvent", params: { sessionId: "s1", event } });
        await flushMicrotasks();
        for (const requestId of ["ask-now", "ordinary"])
          ws.message({ method: "agent/approvalResolved", params: { sessionId: "s1", requestId } });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((approval) => approval.requestId)).toEqual([
        "ask-later",
      ]);
      expect(hook.result.current.approvals[0]?.asynchronous).toBe(true);

      const responses = () =>
        ws.sent
          .map((payload) => JSON.parse(payload))
          .filter((event) => event.type === "approval.respond");
      await act(async () => {
        hook.result.current.respondApproval("ask-later", "approve", { answer: "蓝色" });
        hook.result.current.respondApproval("ask-later", "approve", { answer: "蓝色" });
        await flushMicrotasks();
      });
      expect(responses()).toEqual([
        {
          type: "approval.respond",
          approvalId: "ask-later",
          sessionId: "s1",
          decision: "approve",
          answer: "蓝色",
        },
      ]);
      expect(hook.result.current.approvals).toHaveLength(1);

      await act(async () => {
        ws.message({ type: "error", approvalId: "ask-later", message: "Please retry" });
        hook.result.current.respondApproval("ask-later", "approve", { answer: "蓝色" });
        await flushMicrotasks();
      });
      expect(responses()).toHaveLength(2);
      expect(hook.result.current.approvals).toHaveLength(1);

      await act(async () => {
        ws.message({
          type: "approval.resolved",
          approvalId: "ask-later",
          sessionId: "s1",
          approved: true,
          answer: "蓝色",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
      await hook.unmount();
    });
  }

  test("replayed raw approval after selecting its session hydrates and resolves the card", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const approvalLine = {
      jsonrpc: "2.0",
      method: "agent/approvalRequest",
      params: {
        sessionId: "s2",
        requestId: "ask-1",
        request: {
          toolName: "AskUserQuestion",
          description: "Pick deployment target",
          args: {
            options: ["Staging", "Production"],
            optionsOnly: true,
          },
          riskLevel: "low",
        },
      },
    };

    await act(async () => {
      ws.open();
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectSession("s1");
      await flushMicrotasks();
    });

    await act(async () => {
      ws.message(approvalLine);
      await flushMicrotasks();
    });
    expect(hook.result.current.approvals).toEqual([]);

    await act(async () => {
      hook.result.current.selectSession("s2");
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message(approvalLine);
      await flushMicrotasks();
    });

    expect(hook.result.current.approvals).toHaveLength(1);
    expect(hook.result.current.approvals[0]).toMatchObject({
      requestId: "ask-1",
      sessionId: "s2",
      toolName: "AskUserQuestion",
      description: "Pick deployment target",
      summary: "Pick deployment target",
      risk: "low",
      options: ["Staging", "Production"],
      optionsOnly: true,
    });

    await act(async () => {
      ws.message({
        jsonrpc: "2.0",
        method: "agent/approvalResolved",
        params: { sessionId: "s2", requestId: "ask-1", approved: true },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.approvals).toEqual([]);

    await hook.unmount();
  });
});

describe("useRemoteApp synchronous approval delivery", () => {
  test("a failed delivery immediately resyncs so a still-pending request regains its card", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("s1")];
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const approvalLine = {
      jsonrpc: "2.0",
      method: "agent/approvalRequest",
      params: {
        sessionId: "s1",
        requestId: "write-1",
        request: { toolName: "Write", description: "Write a.txt", args: {}, riskLevel: "medium" },
      },
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
        });
        await host.drain(settle);
      });
      await act(async () => {
        hook.result.current.selectSession("s1");
        await host.drain(settle);
        ws.message(approvalLine);
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.respondApproval("write-1", "approve");
        hook.result.current.respondApproval("write-1", "reject");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toMatchObject([{ requestId: "write-1", submitted: true }]);
      expect(ws.sent.filter(line => JSON.parse(line).type === "approval.respond")).toHaveLength(1);
      const sentBefore = ws.sent.length;

      await act(async () => {
        ws.message({
          type: "error",
          approvalId: "write-1",
          message: "Approval delivery timed out",
        });
        await flushMicrotasks();
      });
      const resync = ws.sent.slice(sentBefore).map((payload) => JSON.parse(payload));
      // Rebinding the viewer makes the Host replay the pending approval.
      expect(resync).toContainEqual({ type: "session.select", sessionId: "s1" });

      // Main replays the request because Core still holds it.
      await act(async () => {
        ws.message(approvalLine);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["write-1"]);
      expect(hook.result.current.approvals[0]?.submitted).toBeUndefined();

      // An unrelated error for an approval this tab never submitted does not resync.
      const sentAfter = ws.sent.length;
      await act(async () => {
        ws.message({ type: "error", approvalId: "someone-else", message: "No pending approval" });
        await flushMicrotasks();
      });
      expect(ws.sent.slice(sentAfter)).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });
});

describe("useRemoteApp cc transcript streaming", () => {
  test("marks an observing room read-only and refuses phone sends", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;

    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] });
      ws.message({
        type: "room.list.ok",
        rooms: [
          {
            id: "room-observe",
            name: "Observed CC",
            cwd: "/repo",
            kind: "codex",
            permissionMode: "default",
            createdAt: 1,
            lastActiveAt: 1,
            open: false,
            observing: true,
          },
        ],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("/repo");
      hook.result.current.openCcSession("thread-observe", "/repo", "default");
      ws.message({
        type: "ccRoom.opened",
        roomId: "room-observe",
        sessionId: "thread-observe",
        status: "observing",
      });
      await flushMicrotasks();
    });

    expect(hook.result.current.activeRoom).toMatchObject({
      id: "room-observe",
      observing: true,
    });
    let sent = true;
    await act(async () => {
      sent = await hook.result.current.sendChat({ text: "must not disappear", attachments: [] });
      await flushMicrotasks();
    });
    expect(sent).toBe(false);
    expect(hook.result.current.notice).toContain("只读");
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({ type: "room.send", roomId: "room-observe" }),
    );

    await hook.unmount();
  });

});

describe("useRemoteApp shared workbench integration", () => {
  test("host notifications use the existing socket and the latest observer without mutating chat", async () => {
    setupBrowser();
    const seen: string[] = [];
    let prefix = "first";
    const hook = await renderHook(() =>
      useRemoteApp({ onNotification: (method) => seen.push(`${prefix}:${method}`) }),
    );
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    prefix = "current";
    await hook.rerender();
    await act(async () => {
      ws.message({
        jsonrpc: "2.0",
        method: "serve/configurationChanged",
        params: { cwd: "/repo" },
      });
      await flushMicrotasks();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(seen).toContain("current:serve/configurationChanged");
    expect(hook.result.current.chat.items).toHaveLength(0);
    await hook.unmount();
  });

  test("a delayed send acceptance cannot pull navigation back or append its user bubble to another session", async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("no attachments expected");
      },
      writable: true,
    });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("old-session"), v3Row("new-selection")];
    const submit = host.answers["session-v2/sessions/submitInput"]!;
    delete host.answers["session-v2/sessions/submitInput"];
    try {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          sessionReadHostId: v3HostId,
        });
        await host.drain(settle);
        hook.result.current.selectSession("old-session");
        await host.drain(settle);
      });
      let accepted!: Promise<boolean>;
      await act(async () => {
        accepted = hook.result.current.sendChat({ text: "old task", attachments: [] });
        await host.drain(settle);
      });
      const [request] = host.pending("session-v2/sessions/submitInput");
      expect(request!.params.sessionId).toBe("old-session");
      await act(async () => {
        hook.result.current.selectSession("new-selection");
        await host.drain(settle);
      });
      await act(async () => {
        host.reply(request!, submit(request!.params, request!)!);
        await host.drain(settle);
      });
      expect(await accepted).toBe(true);
      expect(hook.result.current.activeSessionId).toBe("new-selection");
      const shown = hook.result.current.workSessionRead.selection;
      expect(shown?.sessionId).toBe("new-selection");
      expect(shown?.session?.optimistic ?? []).toEqual([]);
      expect(shown?.session?.visibleItems ?? []).toEqual([]);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });
});

describe("ordinary work selection during session creation", () => {
  const hostId = v3HostId;
  const projectId = v3ProjectId;
  const projectRoot = { projectId, rootId: "fixture-root", cwd: "/fixture" };
  const secondaryRoot = { projectId, rootId: "secondary-root", cwd: "/fixture/secondary" };
  const openMethod = "session-v2/sessions/open";
  const submitMethod = "session-v2/sessions/submitInput";
  const isLegacySelection = (event: { type: string }) =>
    event.type === "session.select" || event.type === "session.recovery.cancel";

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  async function connect(readHost = hostId, otherProject = false) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    if (otherProject) host.projects.push({ projectId: "other", name: "Other" });
    const events = () => ws.sent.map((line) => JSON.parse(line));
    const requests = (method: string) => events().filter((event) => event.method === method);
    const reply = (request: { requestId: string }, result: unknown) =>
      ws.message({ type: "session.v2.reply", requestId: request.requestId, result });
    /** Opens a listed-or-not Session the Host still serves. */
    const grant = (
      request: { requestId: string; params: { sessionId: string } },
      project = projectId,
    ) =>
      host.reply(
        request as V3Frame,
        v3Opened(v3Row(request.params.sessionId, { projectId: project })),
      );
    const refuse = (request: { requestId: string }) => host.reply(request as V3Frame, v3Revoked());
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: readHost,
        workAttachmentUploads: 1,
      });
      if (readHost !== hostId) return;
      await host.drain(settle);
    });
    const select = async (id: string) => {
      await act(async () => {
        expect(hook.result.current.selectSession(id)).toBe(true);
        await settle();
      });
      const request = requests(openMethod).at(-1);
      expect(request.params.sessionId).toBe(id);
      return request;
    };
    return { hook, ws, host, events, requests, reply, grant, refuse, select };
  }

  test("a Bot draft cannot slip through as ordinary input while the phone waits for creation", async () => {
    const { hook, ws, events, requests, host } = await connect();
    const bot = { kind: "direct", profile: "web" } as const;
    host.answers["session-v2/sessions/bots"] = () => ({
      result: {
        kind: "catalog",
        hostId,
        projectId,
        revision: "a".repeat(64),
        contacts: [{ name: "web", label: "前端" }],
        teams: [],
      },
    });
    try {
      const draft = new MobileMessageDraft();
      draft.edit("先等收件人确认");
      await act(async () => {
        expect(hook.result.current.newSession({ projectId }, "前端", "desktop", bot)).toBe(true);
        const sending = draft.send(hook.result.current.sendChat, undefined, () => {});
        const create = events().find((event) => event.type === "session.create");
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "assigned",
          ...projectRoot,
        });
        await host.drain(settle);
        await sending;
      });
      expect(requests(submitMethod)).toEqual([]);
      expect(draft.text).toBe("先等收件人确认");
      await act(async () => { await host.drain(settle); });
      expect(hook.result.current.bots?.blocked).toBe(false);
      await act(async () => {
        const sending = draft.send(hook.result.current.sendChat, "assigned", () => {});
        await host.drain(settle);
        await sending;
      });
      expect(requests(submitMethod)).toHaveLength(1);
      expect(requests(submitMethod)[0].params).toMatchObject({
        sessionId: "assigned",
        input: { bot, text: "先等收件人确认" },
      });
    } finally {
      await hook.unmount();
    }
  });

  test("a lead's chat takes over a member's assignment request, and not its private one", async () => {
    const { hook, ws, events, requests, host } = await connect();
    const bots = "session-v2/sessions/bots";
    const people = ["manager", "web"];
    const scope = { hostId, projectId };
    host.answers[bots] = ({ kind }) => ({
      result:
        kind === "catalog"
          ? {
              ...{ kind, ...scope, revision: "a".repeat(64), teams: [] },
              contacts: people.map((name) => ({ name, label: name })),
            }
          : kind === "group"
            ? {
                ...{ kind, ...scope, sessionId: "lead", teamId: "team.a", unavailable: [] },
                group: {
                  ...{ name: "Release", leadOnly: true },
                  roster: people.map((profileName) => ({ profileName, label: profileName })),
                },
              }
            : { kind, ...scope, sessionId: "lead", teamId: "team.a", run: null },
    });
    const row = (id: string, profile: string, role: "lead" | "member", pendingApprovals = 0) => ({
      ...v3Row(id, { root: projectRoot.cwd, pendingApprovals }),
      profileChoice: { kind: "profile", name: profile },
      team: { id: "team.a", role },
    });
    host.rows = [row("lead", "manager", "lead"), row("member", "web", "member", 2)];
    const ask = (requestId: string, assignment?: object) =>
      ws.message({
        ...{ jsonrpc: "2.0", method: "agent/approvalRequest" },
        params: {
          ...{ sessionId: "member", connectionId: "worker", generation: 1, requestId, assignment },
          request: { toolName: "Bash", args: { command: requestId }, riskLevel: "low" },
        },
      });
    const shown = () => hook.result.current.approvals.map(({ requestId }) => requestId);
    try {
      await act(async () => {
        hook.result.current.refreshSessions();
        await host.drain(settle);
        hook.result.current.bots!.setEnabled(true);
        hook.result.current.selectSession("lead");
        await host.drain(settle);
      });
      // The Host may accept the selection after the first read of the Session.
      await act(async () => void (await host.drain(settle)));
      expect(hook.result.current.bots?.current?.leadOnly).toBe(true);
      await act(async () => {
        ask("private");
        ask("another team", { teamId: "team.b" });
        ask("assigned", { teamId: "team.a" });
        await host.drain(settle);
      });
      expect(shown()).toEqual(["assigned"]);
      // What is left is reached through the member's own chat.
      const current = hook.result.current.bots!.current!;
      expect(botOwnRequests(current, hook.result.current.approvals)).toHaveLength(1);
      // The Host was asked for the cards this viewer may have missed.
      expect(requests(bots).some((frame) => frame.params.relayFor?.sessionId === "member")).toBe(
        true,
      );
      await act(async () => {
        hook.result.current.respondApproval("assigned", "approve");
        await settle();
      });
      expect(events().filter((event) => event.type === "approval.respond")).toMatchObject([
        { approvalId: "assigned", sessionId: "member", relay: { sessionId: "lead", ...scope } },
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("a draft requests its directory row only after first admission without push", async () => {
    const { hook, ws, events, requests, host } = await connect(hostId, true);
    const lists = () => requests("session-v2/sessions/list").length;
    try {
      expect(lists()).toBe(2);
      await act(async () => {
        hook.result.current.newSession({ projectId });
        const create = events().find((event) => event.type === "session.create");
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "assigned",
          ...projectRoot,
        });
        await host.drain(settle);
      });
      expect(lists()).toBe(2);
      await act(async () => {
        const accepted = hook.result.current.sendChat({ text: "first", attachments: [] });
        host.rows = [v3Row("assigned", { root: projectRoot.cwd })];
        host.directoryVersion++;
        await host.drain(settle);
        expect(await accepted).toBe(true);
        hook.result.current.cancelPendingCreation?.();
        await host.drain(settle);
      });
      expect(lists()).toBe(4);
      expect(hook.result.current.sessions.map((row) => row.id)).toContain("assigned");
      expect(requests(submitMethod)).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });

  const targetWrites = (event: { type: string; method?: string }) =>
    isLegacySelection(event) ||
    event.type === "permission.setMode" ||
    event.type === "chat.send" ||
    event.type === "attachment.upload.begin" ||
    event.method === submitMethod ||
    event.method === mobilePrepareInputAttachments;

  for (const status of ["missing", "rejected"] as const) {
    test(`local notices distinguish a ${status} V2 receipt from identical Host text without resending`, async () => {
      const { hook, ws, events, requests, reply } = await connect();
      const draft = new MobileMessageDraft();
      draft.edit("keep this draft");
      const zh = "电脑未找到这条输入。已保留草稿，请确认后手动重发。";
      try {
        await act(async () => {
          hook.result.current.newSession({ projectId });
          const sending = draft.send(hook.result.current.sendChat, undefined, () => {});
          const create = events().find((event) => event.type === "session.create");
          ws.message({
            type: "chat.accepted",
            clientRequestId: create.clientRequestId,
            sessionId: "assigned",
            ...projectRoot,
          });
          await settle();
          // A fresh Session has nothing to read before its first input.
          expect(requests(openMethod)).toEqual([]);
          const submit = requests(submitMethod)[0];
          const { input: _input, channel: _channel, ...scope } = submit.params;
          reply(submit, { receipt: { ...scope, status: "unknown" } });
          await sending;
        });
        expect(draft.deliveryUncertain).toBe(true);
        await act(async () => setRuntimeUILanguage("en"));
        expect(hook.result.current.notice).toContain("Delivery is unconfirmed");
        const method = "session-v2/sessions/getInputReceipt";
        await act(async () => {
          const checking = draft.verify(
            hook.result.current.checkDelivery,
            "session",
            "assigned",
            () => {},
          );
          await settle();
          const check = requests(method)[0];
          reply(check, { ...check.params, status, ...(status === "rejected" && { message: zh }) });
          await checking;
        });
        const frames = [...ws.sent];
        const en =
          "Your computer could not find this message. Your draft is saved. Check before resending it manually.";
        expect(hook.result.current.notice).toBe(status === "missing" ? en : zh);
        await act(async () => setRuntimeUILanguage("zh"));
        expect(hook.result.current.notice).toBe(zh);
        await act(async () => setRuntimeUILanguage("en"));
        expect(hook.result.current.notice).toBe(status === "missing" ? en : zh);
        expect(draft.text).toBe("keep this draft");
        expect(draft.deliveryUncertain).toBe(false);
        expect(requests(method)).toHaveLength(1);
        expect(requests(submitMethod)).toHaveLength(1);
        expect(ws.sent).toEqual(frames);
        expect(FakeWebSocket.instances).toEqual([ws]);
        // Sending again is the person's decision. After "missing" it keeps the
        // key, so the Host can still admit only one of the two.
        const original = requests(submitMethod)[0].params.inputId;
        await act(async () => {
          void draft.send(hook.result.current.sendChat, "assigned", () => {});
          await settle();
          const check = requests(method)[1];
          if (check) reply(check, { ...check.params, status });
          await settle();
        });
        const resent = requests(submitMethod);
        expect(resent).toHaveLength(2);
        expect(resent[1].params.inputId === original).toBe(status === "missing");
      } finally {
        await hook.unmount();
        setRuntimeUILanguage(undefined);
      }
    });
  }

  for (const proven of [true, false])
    test(`a Host that ${proven ? "proves" : "cannot prove"} it registered nothing decides whether the phone may resend`, async () => {
      const { hook, ws, events, requests } = await connect();
      const draft = new MobileMessageDraft();
      draft.edit("keep this draft");
      const send = async (sessionId?: string) => {
        await act(async () => {
          const sending = draft.send(hook.result.current.sendChat, sessionId, () => {});
          const create = events().find((event) => event.type === "session.create");
          if (!sessionId)
            ws.message({
              type: "chat.accepted",
              clientRequestId: create.clientRequestId,
              sessionId: "assigned",
              ...projectRoot,
            });
          await settle();
          const { requestId } = requests(submitMethod).at(-1);
          ws.message({
            type: "session.v2.reply",
            requestId,
            error: {
              code: -32603,
              message: "full",
              ...(proven && { data: { delivery: "not_sent" } }),
            },
          });
          void sending;
          await settle();
        });
      };
      try {
        await act(async () => {
          hook.result.current.newSession({ projectId });
        });
        await send();
        expect(draft.text).toBe("keep this draft");
        expect(draft.deliveryUncertain).toBe(!proven);
        expect(requests(submitMethod)).toHaveLength(1);
        if (!proven) return;
        expect(hook.result.current.notice).toBe("电脑没能登记这条消息，消息没有发送，请重试。");
        await send("assigned");
        const [first, second] = requests(submitMethod);
        expect(second.params.inputId).toBe(first.params.inputId);
      } finally {
        await hook.unmount();
      }
    });

  for (const [label, target, fields, readHost] of [
    ["missing project", { projectId }, { ...projectRoot, projectId: undefined }, hostId],
    ["missing root", { projectId }, { ...projectRoot, rootId: undefined }, hostId],
    ["missing cwd", { projectId }, { ...projectRoot, cwd: undefined }, hostId],
    ["wrong project", { projectId }, { ...projectRoot, projectId: "other" }, hostId],
    ["wrong requested root", { projectId, rootId: secondaryRoot.rootId }, projectRoot, hostId],
    [
      "root on unassigned work",
      { projectId: null },
      { projectId: null, cwd: null, rootId: "other" },
      hostId,
    ],
    ["cwd on unassigned work", { projectId: null }, { projectId: null, cwd: "/other" }, hostId],
    ["missing Host identity", { projectId }, projectRoot, ""],
  ] as const) {
    test(`initial confirmation rejects ${label} before binding and ends the waiting send`, async () => {
      const { hook, ws, events, requests, reply } = await connect(readHost);
      const readImage = spyOn({ bytes: async () => new ArrayBuffer(500_000) }, "bytes");
      const put = spyOn(
        {
          fetch: async (..._args: Parameters<typeof fetch>) => new Response(null, { status: 200 }),
        },
        "fetch",
      );
      const restoreFetch = defineTestProperty(window, "fetch", { value: put, writable: true });
      const rejected = spyOn({ notice: (_reason: string) => {} }, "notice");
      const send = spyOn(
        {
          input: (input: Parameters<ReturnType<typeof useRemoteApp>["sendChat"]>[0]) =>
            hook.result.current.sendChat({ ...input, onRejected: rejected }),
        },
        "input",
      );
      const draft = new MobileMessageDraft();
      const text = "Keep this original draft";
      const model = { kind: "external" as const, id: "fixture-model", label: "Fixture" };
      const attachment = {
        clientId: "picture",
        previewUri: "blob:fixture-preview",
        file: {
          kind: "native-image" as const,
          name: "same.png",
          type: "image/png" as const,
          size: 500_000,
          arrayBuffer: readImage,
        },
      };
      const refreshDraft = () => {};
      draft.edit(text);
      draft.model = model;
      draft.addAttachments([attachment]);
      const start = events().length;
      const failures = hook.result.current.sessionCreationFailures ?? 0;
      try {
        let waiting!: Promise<void>;
        await act(async () => {
          expect(hook.result.current.newSession(target)).toBe(true);
          hook.result.current.setPermissionMode("acceptEdits");
          waiting = draft.send(send, undefined, refreshDraft);
          await settle();
        });
        expect(draft.sending).toBe(true);
        const first = events().find((event) => event.type === "session.create");
        const confirm = (request: typeof first, sessionId: string, metadata: object) =>
          ws.message({
            type: "chat.accepted",
            clientRequestId: request.clientRequestId,
            sessionId,
            ...metadata,
          });
        await act(async () => {
          confirm(first, "invalid", fields);
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBeUndefined();
        expect(hook.result.current.workSessionRead.draftTarget).toBeUndefined();
        expect(hook.result.current.workSessionRead.selection).toBeUndefined();
        expect(hook.result.current.sessionCreationFailures).toBe(failures + 1);
        expect(hook.result.current.notice).toContain("请重试创建");
        expect(requests(openMethod)).toEqual([]);
        expect(events().slice(start).filter(targetWrites)).toEqual([]);
        expect(readImage).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(rejected).toHaveBeenCalledTimes(1);
        expect(rejected.mock.calls[0]?.[0]).toContain("请重试创建");
        expect(draft.sending).toBe(false);
        expect(await send.mock.results[0]?.value).toBe(false);
        await waiting;
        expect(draft.text).toBe(text);
        expect(draft.attachments).toEqual([attachment]);
        expect(draft.model).toBe(model);

        if (readHost !== hostId) return;
        const confirmed =
          target.projectId === null
            ? { projectId: null, cwd: null }
            : "rootId" in target
              ? secondaryRoot
              : projectRoot;
        const scopeProject = confirmed.projectId ?? unassignedSessionProject;
        let retry: typeof first;
        await act(async () => {
          expect(hook.result.current.newSession(target)).toBe(true);
          retry = events().findLast((event) => event.type === "session.create");
          expect(retry.clientRequestId).not.toBe(first.clientRequestId);
          expect(retry).toMatchObject(target);
          confirm(first, "late", confirmed);
          ws.message({ type: "chat.accepted", sessionId: "uncorrelated", ...confirmed });
          await settle();
          expect(requests(openMethod)).toEqual([]);
        });
        expect(hook.result.current.activeSessionId).toBeUndefined();
        expect(hook.result.current.workSessionRead.draftTarget).toBeUndefined();
        await act(async () => {
          confirm(retry, "correct", confirmed);
          await settle();
          confirm(retry, "duplicate", confirmed);
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("correct");
        const draftTarget = hook.result.current.workSessionRead.draftTarget;
        expect(draftTarget).toMatchObject({
          sessionId: "correct",
          projectId: confirmed.projectId,
          cwd: confirmed.cwd ?? undefined,
        });
        expect(hook.result.current.workSessionRead.selection).toMatchObject({
          sessionId: "correct",
          phase: "fresh",
        });
        expect(hook.result.current.sessionCreationFailures).toBe(failures + 1);
        expect(requests(openMethod)).toEqual([]);
        expect(events().slice(start).filter(targetWrites)).toEqual([]);
        expect(put).not.toHaveBeenCalled();
        expect(readImage).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
        expect(draft.text).toBe(text);
        expect(draft.attachments[0]).toBe(attachment);
        expect(draft.model).toBe(model);

        const uploadId = "u".repeat(32);
        let manual!: Promise<void>;
        await act(async () => {
          manual = draft.send(
            send,
            "correct",
            refreshDraft,
            undefined,
            "session",
            draftTarget?.key,
          );
          await settle();
          const writes = events().slice(start).filter(targetWrites);
          expect(writes).toHaveLength(1);
          const [prepare] = writes;
          expect(prepare.method).toBe(mobilePrepareInputAttachments);
          expect(prepare.params).toMatchObject({
            hostId,
            projectId: scopeProject,
            sessionId: "correct",
            modelKey: model.id,
            uploads: [{ clientId: "picture", name: "same.png", mime: "image/png", size: 500_000 }],
          });
          reply(prepare, [
            {
              clientId: "picture",
              uploadId,
              putUrl: `/api/mobile/uploads/${uploadId}`,
              expiresAt: Date.now() + 10_000,
            },
          ]);
          await settle();
        });
        expect(put).toHaveBeenCalledTimes(1);
        expect(put.mock.calls[0]?.[1]).toMatchObject({ method: "PUT" });
        expect(readImage).toHaveBeenCalledTimes(1);
        expect(requests(submitMethod)).toHaveLength(1);
        const submit = requests(submitMethod)[0];
        const { input, channel, ...scope } = submit.params;
        expect({ ...scope, channel }).toMatchObject({
          hostId,
          projectId: scopeProject,
          sessionId: "correct",
          channel: "mobile",
        });
        expect(input).toMatchObject({
          text,
          modelKey: model.id,
          attachments: [{ uploadId }],
        });
        await act(async () => {
          reply(submit, { receipt: { ...scope, status: "accepted", turnId: "fixture-turn" } });
          expect(await send.mock.results[1]?.value).toBe(true);
          await manual;
        });
        expect(draft.empty).toBe(true);
        // The accepted message made it the Session's own model.
        expect(draft.model).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(2);
        expect(requests(submitMethod)).toHaveLength(1);
      } finally {
        await hook.unmount();
        restoreFetch();
      }
    });
  }

  test("a valid initial confirmation pins the target before a foreign registration can claim it", async () => {
    const { hook, ws, events, requests, grant } = await connect(hostId, true);
    try {
      let waiting!: Promise<boolean>;
      await act(async () => {
        expect(hook.result.current.newSession({ projectId, rootId: projectRoot.rootId })).toBe(
          true,
        );
        waiting = hook.result.current.sendChat({ text: "Keep this text", attachments: [] });
        const create = events().find((event) => event.type === "session.create");
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "assigned",
          ...projectRoot,
        });
        await settle();
        expect(hook.result.current.workSessionRead.draftTarget).toMatchObject({
          sessionId: "assigned",
          projectId,
        });
        const submit = requests(submitMethod)[0];
        expect(submit.params).toMatchObject({ sessionId: "assigned", projectId });
        const { input: _input, channel: _channel, ...scope } = submit.params;
        ws.message({
          type: "session.v2.reply",
          requestId: submit.requestId,
          result: { receipt: { ...scope, status: "accepted", turnId: "first" } },
        });
        expect(await waiting).toBe(true);
        await settle();
        // The Host now reports the registered Session in another project.
        grant(requests(openMethod).at(-1), "other");
        await settle();
      });
      // Not yet listed in the directory, so the refusal reads as unregistered.
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "assigned",
        phase: "unregistered",
      });
      expect(hook.result.current.workSessionRead.draftTarget).toMatchObject({
        sessionId: "assigned",
        projectId,
        cwd: projectRoot.cwd,
      });
      expect(
        await hook.result.current.sendChat({ text: "not to another project", attachments: [] }),
      ).toBe(false);
      expect(events().filter(targetWrites)).toHaveLength(1);
      expect(events().filter((event) => event.type === "session.select")).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  for (const [target, fields, scopeProject] of [
    [{ projectId }, projectRoot, projectId],
    [{ projectId, rootId: secondaryRoot.rootId }, secondaryRoot, projectId],
    [{ projectId: null }, { projectId: null, cwd: null }, unassignedSessionProject],
  ] as const) {
    const root =
      target.projectId === null
        ? "unassigned"
        : "rootId" in target
          ? "specified root"
          : "primary root";
    test(`initial confirmation accepts the Host-issued scope for the ${root}`, async () => {
      const { hook, ws, events, requests, reply } = await connect();
      try {
        let waiting!: Promise<boolean>;
        let confirm!: () => void;
        await act(async () => {
          expect(hook.result.current.newSession(target)).toBe(true);
          waiting = hook.result.current.sendChat({ text: "first text", attachments: [] });
          const create = events().find((event) => event.type === "session.create");
          expect(create.rootId).toBe("rootId" in target ? target.rootId : undefined);
          confirm = () =>
            ws.message({
              type: "chat.accepted",
              clientRequestId: create.clientRequestId,
              sessionId: "assigned",
              ...fields,
            });
          confirm();
          confirm();
          await settle();
          expect(requests(openMethod)).toEqual([]);
        });
        expect(hook.result.current.activeSessionId).toBe("assigned");
        expect(hook.result.current.workSessionRead.draftTarget).toMatchObject({
          sessionId: "assigned",
          projectId: target.projectId,
          cwd: fields.cwd ?? undefined,
        });
        const writes = events().filter(targetWrites);
        expect(writes).toHaveLength(1);
        const [submit] = writes;
        expect(submit.method).toBe(submitMethod);
        const { input, channel, ...scope } = submit.params;
        expect({ ...scope, channel }).toMatchObject({
          hostId,
          projectId: scopeProject,
          sessionId: "assigned",
          channel: "mobile",
        });
        expect(input.text).toBe("first text");
        await act(async () => {
          confirm();
          reply(submit, { receipt: { ...scope, status: "accepted", turnId: "initial-turn" } });
          expect(await waiting).toBe(true);
          confirm();
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("assigned");
        expect(events().filter(targetWrites)).toHaveLength(1);
      } finally {
        await hook.unmount();
      }
    });
  }

  test("an unregistered existing session stays read-only and sends nothing", async () => {
    const { hook, events, requests, refuse, select } = await connect();
    try {
      const old = await select("unlisted");
      await act(async () => {
        refuse(old);
        await settle();
        expect(await hook.result.current.sendChat({ text: "keep editable", attachments: [] })).toBe(
          false,
        );
      });
      expect(hook.result.current.activeSessionId).toBe("unlisted");
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "unlisted",
        phase: "unregistered",
      });
      expect(requests(submitMethod)).toEqual([]);
      expect(events().filter((event) => event.type === "chat.send")).toEqual([]);
      expect(events().filter((event) => event.type === "session.select")).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("revocation ends an initial creation before a delayed confirmation can bind it", async () => {
    const { hook, ws, events, requests } = await connect();
    try {
      let waiting!: Promise<boolean>;
      await act(async () => {
        expect(hook.result.current.newSession({ projectId })).toBe(true);
        waiting = hook.result.current.sendChat({ text: "still local", attachments: [] });
        ws.message({ type: "auth.failed", message: "revoked", revoked: true });
        await settle();
      });
      const create = events().find((event) => event.type === "session.create");
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "late",
          ...projectRoot,
        });
        expect(await waiting).toBe(false);
      });
      expect(hook.result.current.status).toBe("unpaired");
      expect(hook.result.current.activeSessionId).toBeUndefined();
      expect(hook.result.current.workSessionRead.draftTarget).toBeUndefined();
      expect(requests(openMethod)).toEqual([]);
      expect(events().filter(targetWrites)).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  for (const oldFirst of [true, false]) {
    for (const oldKind of ["unregistered", "registered"]) {
      test(`the draft submits only to the created ID when the ${oldKind} read returns ${oldFirst ? "first" : "last"}`, async () => {
        const { hook, ws, events, requests, reply, grant, refuse, select } = await connect();
        try {
          const old = await select("old");
          const start = events().length;
          const body = "first input";
          let send!: Promise<boolean>;
          await act(async () => {
            expect(hook.result.current.newSession({ projectId })).toBe(true);
            expect(hook.result.current.newSession({ projectId })).toBe(false);
            send = hook.result.current.sendChat({ text: body, attachments: [] });
            await settle();
          });
          const create = events()
            .slice(start)
            .filter((event) => event.type === "session.create");
          expect(create).toHaveLength(1);
          const releaseOld = () => (oldKind === "unregistered" ? refuse(old) : grant(old));
          const releaseCreation = () =>
            ws.message({
              type: "chat.accepted",
              clientRequestId: create[0].clientRequestId,
              sessionId: "new",
              ...projectRoot,
            });
          await act(async () => {
            ws.message({ type: "chat.accepted", sessionId: "uncorrelated" });
            ws.message({ type: "chat.accepted", clientRequestId: create[0].clientRequestId });
            await settle();
          });
          expect(hook.result.current.activeSessionId).toBeUndefined();
          if (oldFirst)
            await act(async () => {
              releaseOld();
              await settle();
            });
          expect(requests(submitMethod)).toHaveLength(0);
          expect(events().slice(start).filter(isLegacySelection)).toEqual([]);
          await act(async () => {
            releaseCreation();
            await settle();
            expect(requests(openMethod).map((request) => request.params.sessionId)).toEqual([
              "old",
            ]);
            if (!oldFirst) releaseOld();
            await settle();
          });
          expect(requests(submitMethod)).toHaveLength(1);
          const submit = requests(submitMethod)[0];
          const { input, channel, ...scope } = submit.params;
          expect({ ...scope, channel }).toMatchObject({
            hostId,
            sessionId: "new",
            projectId,
            channel: "mobile",
          });
          expect(input.text).toBe(body);
          await act(async () => {
            reply(submit, { receipt: { ...scope, status: "accepted", turnId: "fixture-turn" } });
            expect(await send).toBe(true);
          });
          expect(hook.result.current.activeSessionId).toBe("new");
          expect(events().slice(start).filter(isLegacySelection)).toEqual([]);
          expect(events().filter((event) => event.type === "chat.send")).toEqual([]);
        } finally {
          await hook.unmount();
        }
      });
    }
  }

  test("a failed socket send leaves the in-progress selection and earlier creation intact", async () => {
    const { hook, ws, events, grant, select } = await connect();
    try {
      const old = await select("old");
      const send = ws.send.bind(ws);
      const failCreate = () => {
        ws.send = (frame) => {
          if (JSON.parse(frame).type === "session.create")
            throw new Error("socket closed during send");
          send(frame);
        };
      };
      await act(async () => {
        failCreate();
        expect(hook.result.current.newSession({ projectId })).toBe(false);
        grant(old);
        await settle();
      });
      expect(hook.result.current.activeSessionId).toBe("old");
      expect(
        events()
          .filter((event) => event.type === "session.select")
          .map((event) => event.sessionId),
      ).toEqual(["old"]);
      await act(async () => {
        ws.send = send;
        expect(hook.result.current.newSession({ projectId })).toBe(true);
        failCreate();
        expect(hook.result.current.newSession({ projectId: "another-project" })).toBe(false);
        const create = events().find((event) => event.type === "session.create");
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "new",
          ...projectRoot,
        });
        await settle();
      });
      expect(hook.result.current.activeSessionId).toBe("new");
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "new",
        phase: "fresh",
      });
    } finally {
      await hook.unmount();
    }
  });

  test("A/B/A reselect accepts only the newest read even though the ID is the same", async () => {
    const { hook, events, grant, select } = await connect();
    try {
      const firstA = await select("session-a");
      const b = await select("session-b");
      const lastA = await select("session-a");
      await act(async () => {
        grant(firstA);
        grant(b);
        await settle();
      });
      expect(events().filter(isLegacySelection)).toEqual([]);
      await act(async () => {
        grant(lastA);
        await settle();
      });
      expect(
        events()
          .filter(isLegacySelection)
          .map((event) => event.sessionId),
      ).toEqual(["session-a"]);
    } finally {
      await hook.unmount();
    }
  });

  for (const delivery of ["after render", "before render", "never"]) {
    test(`online renewal immediately retires the old v2 creation (confirmation ${delivery})`, async () => {
      setupBrowser();
      window.location.origin = "https://127.0.0.1:52172";
      const now = 1_800_000_000_000;
      const restoreClock = defineTestProperty(Date, "now", { value: () => now });
      const set = globalThis.setTimeout;
      let renew: (() => void) | undefined;
      const creationTimers: (() => void)[] = [];
      const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
        value: (run: () => void, ms: number, ...args: unknown[]) => {
          if (ms === 240_000) renew = run;
          else if (ms === 30_000) creationTimers.push(run);
          return set(run, ms, ...args);
        },
      });
      const restoreFetch = defineTestProperty(globalThis, "fetch", {
        value: async (url: string, opts: RequestInit) => {
          if (url === "/__relay/session/resume")
            return Response.json({ handoff: "h".repeat(43), expiresAt: now + 300_000 });
          expect(url).toBe("/api/v1/relay/session");
          return Response.json({
            ...(opts.method === "POST" ? {} : { active: true }),
            deviceId: "fixture",
            secretHash: "a".repeat(43),
            expiresAt: now + 300_000,
          });
        },
      });
      const hook = await renderHook(() => useRemoteApp());
      const old = FakeWebSocket.instances[0]!;
      const auth = {
        type: "auth.ok",
        device: { id: "fixture", name: "Local" },
        sessionReadHostId: hostId,
        capabilities: { turnQueue: 1 },
      };
      const frames = (socket: FakeWebSocket) => socket.sent.map((line) => JSON.parse(line));
      const writes = () =>
        FakeWebSocket.instances
          .flatMap(frames)
          .filter((event) => event.method === submitMethod || event.type === "chat.send");
      const draft = { text: "retained on renewal", attachments: [] };
      const queue = (epoch: string) => ({
        type: "queue.state",
        target: { kind: "room", roomId: "queued-room" },
        epoch,
        revision: 1,
        entries: [],
      });
      try {
        await act(async () => {
          old.open();
          old.message(auth);
          await settle();
        });
        let attempted!: Promise<boolean>;
        await act(async () => {
          expect(hook.result.current.newSession({ projectId })).toBe(true);
          expect(hook.result.current.newSession({ projectId })).toBe(false);
          attempted = hook.result.current.sendChat(draft);
          await settle();
        });
        const first = frames(old).find((event) => event.type === "session.create");
        expect(creationTimers).toHaveLength(1);
        expect(renew).toBeDefined();
        await act(async () => {
          renew!();
          await settle();
        });
        const next = FakeWebSocket.instances[1]!;
        const oldCallback = old.onmessage!;
        const late = {
          type: "chat.accepted",
          clientRequestId: first.clientRequestId,
          sessionId: "expired",
          ...projectRoot,
        };
        await act(async () => {
          next.open();
          next.message(queue("premature"));
          next.message(auth);
          oldCallback({ data: JSON.stringify(queue("retired")) });
          next.message(queue("current"));
          if (delivery === "before render") next.message(late);
          await settle();
        });
        await act(async () => {
          expect(frames(next).find((event) => event.method === "initialize")).toBeDefined();
          await new V3Host(next).drain(settle);
        });
        expect(hook.result.current.status).toBe("online");
        expect(old.readyState).toBe(FakeWebSocket.CLOSED);
        await act(async () => {
          old.message(late);
          if (delivery === "after render") next.message(late);
          expect(await attempted).toBe(false);
        });
        expect(hook.result.current.activeSessionId).toBeUndefined();
        expect(writes()).toEqual([]);
        const retry = await act(async () => hook.result.current.newSession({ projectId }));
        expect(retry).toBe(true);
        const second = frames(next).find((event) => event.type === "session.create");
        expect(second.clientRequestId).not.toBe(first.clientRequestId);
        await act(async () => {
          creationTimers[0]!(); // A callback queued before its timer was cleared.
          next.message(late);
          next.message({
            type: "error",
            clientRequestId: first.clientRequestId,
            message: "expired",
          });
          next.message({ type: "chat.accepted", sessionId: "unassociated" });
          next.message({
            ...late,
            clientRequestId: second.clientRequestId,
            sessionId: "replacement",
          });
          next.message({ type: "chat.accepted", sessionId: "unassociated" });
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("replacement");
        expect(writes()).toEqual([]);
        expect(hook.result.current.workSessionRead.selection).toMatchObject({
          sessionId: "replacement",
          phase: "fresh",
        });
        let retrySend!: Promise<boolean>;
        await act(async () => {
          retrySend = hook.result.current.sendChat(draft);
          await settle();
        });
        expect(writes()).toHaveLength(1);
        const request = writes()[0];
        expect(frames(old)).not.toContainEqual(request);
        expect(request.params).toMatchObject({ sessionId: "replacement", projectId, input: draft });
        const { input: _input, channel: _channel, ...scope } = request.params;
        await act(async () => {
          next.message({
            type: "session.v2.reply",
            requestId: request.requestId,
            result: { receipt: { ...scope, status: "accepted", turnId: "retained-turn" } },
          });
          expect(await retrySend).toBe(true);
        });
        expect(frames(next).filter((event) => event.type === "queue.resume")).toEqual([]);
      } finally {
        await hook.unmount();
        restoreFetch();
        restoreTimer();
        restoreClock();
      }
    });
  }

  for (const action of ["cancel", "project", "newer creation", "disconnect"]) {
    test(`a late confirmation cannot send the waiting draft after ${action}`, async () => {
      const { hook, ws, events, requests, refuse, select } = await connect();
      try {
        const old = await select("old");
        let send!: Promise<boolean>;
        await act(async () => {
          expect(hook.result.current.newSession({ projectId })).toBe(true);
          send = hook.result.current.sendChat({ text: "unsent", attachments: [] });
          await settle();
        });
        const first = events().find((event) => event.type === "session.create");
        await act(async () => {
          if (action === "cancel") hook.result.current.cancelPendingCreation?.();
          if (action === "project") hook.result.current.selectProject("/other");
          if (action === "newer creation")
            expect(hook.result.current.newSession({ projectId: "other-project" })).toBe(true);
          if (action === "disconnect") ws.close();
          refuse(old);
          ws.message({
            type: "chat.accepted",
            clientRequestId: first.clientRequestId,
            sessionId: "late",
          });
          await settle();
        });
        expect(await send).toBe(false);
        expect(hook.result.current.activeSessionId).toBeUndefined();
        expect(requests(submitMethod)).toHaveLength(0);
        expect(events().filter(isLegacySelection)).toEqual([]);
        if (action === "newer creation") {
          const second = events().findLast((event) => event.type === "session.create");
          expect(second.clientRequestId).not.toBe(first.clientRequestId);
          await act(async () => {
            ws.message({
              type: "chat.accepted",
              clientRequestId: second.clientRequestId,
              sessionId: "newest",
              projectId: "other-project",
              rootId: "other-root",
              cwd: "/other",
            });
            await settle();
          });
          expect(hook.result.current.activeSessionId).toBe("newest");
          expect(requests(submitMethod)).toHaveLength(0);
        }
      } finally {
        await hook.unmount();
      }
    });
  }
});

describe("useRemoteApp correlated session creation", () => {
  test("late creation acknowledgement and its list refresh cannot replace an explicit session selection", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.newSession({ projectId: null });
      await flushMicrotasks();
    });
    const request = ws.sent
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "session.create");
    expect(request.clientRequestId).toBeString();
    await act(async () => {
      hook.result.current.selectSession("chosen");
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        clientRequestId: request.clientRequestId,
        sessionId: "late-created",
        cwd: "/late",
      });
      hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
    expect(hook.result.current.activeSessionId).toBe("chosen");
    expect(hook.result.current.chat.items).toHaveLength(0);
    await hook.unmount();
  });
});

test("actual hook and controller preserve draft, attachments, model and permission across empty reconnect failure and retry", async () => {
  setupBrowser();
  const hook = await renderHook(() => {
    const app = useRemoteApp();
    return { app, controller: useDesktopController(app, undefined, () => {}) };
  });
  const first = FakeWebSocket.instances[0]!;
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const hostFor = (ws: FakeWebSocket) => {
    const host = new V3Host(ws);
    host.projects.push({ projectId: unassignedSessionProject, name: "Unassigned" });
    return host;
  };
  const firstHost = hostFor(first);
  const picker = () => (hook.result.current.controller.modelSelector as any).props;
  try {
    await act(async () => {
      first.open();
      first.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId });
      first.message({
        type: "runtime.models.ok",
        models: [
          {
            key: "codex/fixture",
            label: "Fixture",
            provider: "codex",
            kind: "codex",
            maxContextTokens: 1000,
          },
        ],
      });
      await firstHost.drain(settle);
    });
    await act(async () => {
      hook.result.current.controller.newSession({ projectId: null });
      await flushMicrotasks();
    });
    const create = first.sent
      .map((line) => JSON.parse(line))
      .findLast((event) => event.type === "session.create");
    await act(async () => {
      first.message({
        type: "chat.accepted",
        clientRequestId: create.clientRequestId,
        sessionId: "empty-old",
        projectId: null,
        cwd: null,
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.controller.setDraft("keep this unsent task");
      picker().onChange("codex/fixture");
      hook.result.current.controller.addFiles([
        new File(["owned"], "kept.png", { type: "image/png" }),
      ] as unknown as FileList);
      hook.result.current.app.setPermissionMode("default");
      await flushMicrotasks();
    });
    await act(async () => {
      first.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const next = FakeWebSocket.instances.at(-1)!;
    const nextHost = hostFor(next);
    await act(async () => {
      next.open();
      next.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId });
      await nextHost.drain(settle);
    });
    const sent = () => next.sent.map((line) => JSON.parse(line));
    const replacement = sent().findLast((event) => event.type === "session.create");
    expect(replacement).toMatchObject({ projectId: null, permissionMode: "default" });
    expect(hook.result.current.controller.activeId).toBe("empty-old");
    expect(hook.result.current.controller.send()).toBe(false);
    await act(async () => {
      next.message({
        type: "error",
        clientRequestId: replacement.clientRequestId,
        message: "temporary root failure",
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.controller.draft).toBe("keep this unsent task");
    expect(hook.result.current.controller.files.map((file) => file.name)).toEqual(["kept.png"]);
    expect(picker().value).toBe("codex/fixture");
    await act(async () => {
      hook.result.current.controller.setDraft("keep this unsent task plus new typing");
      picker().onRetryCreation();
      // The retry first re-reads the directory to confirm the draft is still unregistered.
      await nextHost.drain(settle);
    });
    const retry = sent().findLast((event) => event.type === "session.create");
    await act(async () => {
      next.message({
        type: "chat.accepted",
        clientRequestId: replacement.clientRequestId,
        sessionId: "late-old",
      });
      next.message({
        type: "chat.accepted",
        clientRequestId: retry.clientRequestId,
        sessionId: "empty-new",
        projectId: null,
        cwd: null,
      });
      await nextHost.drain(settle);
    });
    expect(hook.result.current.controller.activeId).toBe("empty-new");
    expect(hook.result.current.controller.draft).toBe("keep this unsent task plus new typing");
    expect(hook.result.current.controller.files.map((file) => file.name)).toEqual(["kept.png"]);
    expect(picker().value).toBe("codex/fixture");
    expect(hook.result.current.app.permissionMode).toBe("default");
    expect(hook.result.current.controller.loading).toBe(false);
    expect(
      sent().some(
        (event) =>
          ["chat.send", "attachment.upload.begin"].includes(event.type) ||
          event.method === "session-v2/sessions/submitInput",
      ),
    ).toBe(false);
  } finally {
    await hook.unmount();
  }
});

describe("Desktop composer sends through Session v3 input", () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const submit = "session-v2/sessions/submitInput";
  const receipt = "session-v2/sessions/getInputReceipt";
  /** A Desktop hook/controller pair bound to a confirmed empty Session on a v3 Host. */
  async function desktopSession(
    fetch: (url: string, init?: RequestInit) => Promise<Response>,
    beforeAcceptance?: (controller: ReturnType<typeof useDesktopController>) => void,
  ) {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", { value: fetch, writable: true });
    const hook = await renderHook(() => useDesktopController(useRemoteApp(), undefined, () => {}));
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.projects.push({ projectId: unassignedSessionProject, name: "Unassigned" });
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
        workAttachmentUploads: 1,
      });
      await host.drain(settle);
    });
    await act(async () => {
      hook.result.current.newSession({ projectId: null });
      await flushMicrotasks();
    });
    const creation = ws.sent
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "session.create");
    if (beforeAcceptance) await act(async () => beforeAcceptance(hook.result.current));
    host.rows = [v3Row("mobile-durable", { projectId: unassignedSessionProject })];
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        clientRequestId: creation.clientRequestId,
        sessionId: "mobile-durable",
        projectId: null,
        cwd: null,
      });
      await host.drain(settle);
    });
    expect(hook.result.current.activeId).toBe("mobile-durable");
    return { hook, ws, host, restoreFetch };
  }
  const noFetch = async (): Promise<Response> => {
    throw new Error("no image requests expected");
  };

  test("the actual Desktop hook/controller pair keeps drafts through create and send acceptance on one socket", async () => {
    const { hook, host, restoreFetch } = await desktopSession(noFetch, (controller) =>
      controller.setDraft("typed before session exists"),
    );
    try {
      expect(hook.result.current.draft).toBe("typed before session exists");
      delete host.answers[submit];
      await act(async () => {
        hook.result.current.send();
        await host.drain(settle);
      });
      const [message] = host.pending(submit);
      expect(message!.params).toMatchObject({ sessionId: "mobile-durable" });
      await act(async () => {
        hook.result.current.setDraft("next draft while accepting");
      });
      await act(async () => {
        host.reply(message!, {
          result: {
            receipt: { ...V3Host.scope(message!.params), status: "accepted", turnId: "t" },
          },
        });
        await host.drain(settle);
      });
      expect(hook.result.current.draft).toBe("next draft while accepting");
      expect(host.reads(submit)).toHaveLength(1);
      expect(FakeWebSocket.instances).toHaveLength(1);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });

  for (const outcome of ["uncertain", "rejected"] as const) {
    test(`Desktop retries ${outcome} admission with the appropriate intent identity`, async () => {
      const { hook, ws, host, restoreFetch } = await desktopSession(
        async () => new Response(null, { status: 200 }),
      );
      try {
        host.answers[submit] = (params) =>
          outcome === "uncertain"
            ? v3Error(-32603, "worker did not acknowledge the run")
            : {
                result: {
                  receipt: {
                    ...V3Host.scope(params),
                    status: "rejected",
                    message: "invalid input",
                  },
                },
              };
        await act(async () => {
          hook.result.current.setDraft("perform operation once");
          hook.result.current.addFiles([
            new File(["owned image"], "task.png", { type: "image/png" }),
          ] as unknown as FileList);
        });
        await act(async () => {
          expect(hook.result.current.send()).toBe(true);
          await host.drain(settle);
        });
        const [first] = host.reads(submit);
        expect(first!.params.input.attachments).toHaveLength(1);
        expect(hook.result.current.draft).toBe("perform operation once");
        expect(hook.result.current.files.map((file) => file.name)).toEqual(["task.png"]);
        expect(hook.result.current.error).toContain(
          outcome === "rejected" ? "消息未送达" : "无法确认消息是否已送达",
        );
        if (outcome === "rejected") {
          expect(hook.result.current.error).toContain("invalid input");
          expect(hook.result.current.error).not.toContain("图片发送失败");
        } else expect(hook.result.current.error).not.toContain("消息未送达");
        if (outcome === "uncertain") {
          // A receipt check that cannot leave the socket keeps the original
          // uncertainty instead of manufacturing a new ID for the next attempt.
          ws.readyState = FakeWebSocket.CLOSED;
          await act(async () => {
            expect(hook.result.current.send()).toBe(true);
            await host.drain(settle);
          });
          expect(hook.result.current.draft).toBe("perform operation once");
          expect(hook.result.current.files.map((file) => file.name)).toEqual(["task.png"]);
          expect(hook.result.current.error).toContain("无法确认消息是否已送达");
          ws.readyState = FakeWebSocket.OPEN;
        }
        host.answers[submit] = (params) => ({
          result: { receipt: { ...V3Host.scope(params), status: "accepted", turnId: "t" } },
        });
        await act(async () => {
          expect(hook.result.current.send()).toBe(true);
          await host.drain(settle);
        });
        const submits = host.reads(submit);
        if (outcome === "uncertain") {
          // The same intent is only asked about, never submitted again.
          expect(submits).toHaveLength(1);
          expect(host.reads(receipt).at(-1)!.params.inputId).toBe(first!.params.inputId);
        } else {
          expect(submits).toHaveLength(2);
          expect(submits[1]!.params.input.text).toBe(first!.params.input.text);
          expect(submits[1]!.params.inputId).not.toBe(first!.params.inputId);
        }
        expect(hook.result.current.draft).toBe("");
        expect(hook.result.current.files).toHaveLength(0);
      } finally {
        await hook.unmount();
        restoreFetch();
      }
    });
  }

  for (const failure of ["connection", "upload"] as const) {
    test(`Desktop displays a ${failure} failure before sending and retains the draft`, async () => {
      const { hook, ws, host, restoreFetch } = await desktopSession(
        async () => new Response(null, { status: 413 }),
      );
      try {
        await act(async () => {
          hook.result.current.setDraft("keep this task");
          hook.result.current.addFiles([
            new File([new Uint8Array(failure === "upload" ? 256 * 1024 + 1 : 1)], "kept.png", {
              type: "image/png",
            }),
          ] as unknown as FileList);
        });
        // The connection can stop accepting frames before React sees it offline.
        if (failure === "connection") ws.readyState = FakeWebSocket.CLOSED;
        await act(async () => {
          expect(hook.result.current.send()).toBe(true);
          await host.drain(settle);
        });
        expect(hook.result.current.error).toContain(
          failure === "connection" ? "发送前与电脑的连接已改变" : "Image upload failed (413)",
        );
        expect(hook.result.current.error).toContain("消息未送达，内容和附件已保留");
        expect(hook.result.current.uncertain).toBe(false);
        expect(hook.result.current.draft).toBe("keep this task");
        expect(hook.result.current.files.map((file) => file.name)).toEqual(["kept.png"]);
        expect(host.reads(submit)).toHaveLength(0);
      } finally {
        await hook.unmount();
        restoreFetch();
      }
    });
  }
});

describe("useRemoteApp CLI room controls", () => {
  const room = {
    id: "room-cli",
    name: "CLI",
    cwd: "/repo",
    kind: "claude-code" as const,
    permissionMode: "bypassPermissions" as const,
    createdAt: 1,
    lastActiveAt: 1,
    open: true,
    observing: false,
  };

  async function openRoom(modelSelection = false) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("room-" + room.id, {origin:"cli-room",runtime:"claude-code"})];
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
        capabilities: modelSelection ? { ccRoomModelSelection: 1 } : {},
      });
      ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] });
      await host.drain(flushMicrotasks);
    });
    await act(async () => {
      hook.result.current.selectProject("/repo");
      hook.result.current.openCcSession("thread-cli", "/repo", "bypassPermissions");
      await host.drain(flushMicrotasks);
      ws.message({
        type: "ccRoom.opened",
        roomId: room.id,
        sessionId: "thread-cli",
        status: "running",
      });
      ws.message({ type: "room.list.ok", rooms: [room] });
      await host.drain(flushMicrotasks);
    });
    const sent = () => ws.sent.map((payload) => JSON.parse(payload));
    const approval = (requestId: string, askUser?: unknown) =>
      ws.message({
        type: "ccRoom.approvalRequest",
        roomId: room.id,
        req: { requestId, toolName: askUser ? "AskUserQuestion" : "Read", input: {}, askUser },
      });
    return { hook, ws, sent, approval };
  }

  test("a send owned by a previous CLI room reaches neither the current room nor a native Session", async () => {
    const { hook, sent } = await openRoom(true);
    try {
      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await hook.result.current.sendChat({
          expectedRoomId: "previous-room",
          text: "keep this in the original room",
          attachments: [],
        });
      });
      expect(accepted).toBe(false);
      expect(sent().some((event) => event.type === "room.send" || event.type === "chat.send")).toBe(
        false,
      );
    } finally {
      await hook.unmount();
    }
  });

  test("local notices for missing CLI model confirmations follow the current language without reopening", async () => {
    const { hook, ws, sent } = await openRoom(true);
    try {
      await act(async () => {
        ws.message({
          type: "runtime.models.ok",
          models: [{ key: "claude-code/model", kind: "claude-code", label: "Model" }],
        });
      });
      await act(async () => hook.result.current.setCcRoomModel!("claude-code/model"));
      const request = sent().findLast((frame) => frame.type === "ccRoom.openSession");
      expect(request.modelKey).toBe("claude-code/model");
      await act(async () => saveUILanguage("en"));
      await act(async () => {
        ws.message({
          type: "ccRoom.opened",
          roomId: room.id,
          sessionId: request.sessionId,
          requestId: request.requestId,
          status: "running",
        });
      });
      expect(hook.result.current.notice).toContain("did not confirm the CLI model");
      const frames = [...ws.sent];
      await act(async () => saveUILanguage("zh"));
      expect(hook.result.current.notice).toBe("此电脑未确认 CLI 模型设置，请更新桌面端后重试。");
      expect(ws.sent).toEqual(frames);
      expect(FakeWebSocket.instances).toEqual([ws]);
      expect(hook.result.current.activeRoom?.modelKey).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("CLI model switching preserves transcript and accepts only the exact Host selection acknowledgement", async () => {
    const { hook, ws, sent } = await openRoom(true);
    try {
      await act(async () => {
        ws.message({
          type: "runtime.models.ok",
          models: [
            {
              key: "claude-code/fixture",
              label: "Fixture",
              kind: "claude-code",
              provider: "claude-code",
              maxContextTokens: 100,
            },
            {
              key: "codex/fixture",
              label: "Other CLI",
              kind: "codex",
              provider: "codex",
              maxContextTokens: 100,
            },
          ],
        });
      });
      const transcript = hook.result.current.chat;
      const opens = () => sent().filter((event) => event.type === "ccRoom.openSession");
      const before = opens().length;
      await act(async () => {
        hook.result.current.setCcRoomModel!("codex/fixture");
        await flushMicrotasks();
      });
      expect(opens()).toHaveLength(before);
      await act(async () => {
        hook.result.current.setCcRoomModel!("claude-code/fixture");
        await flushMicrotasks();
      });
      const request = opens().at(-1)!;
      expect(request).toMatchObject({
        roomId: room.id,
        sessionId: "thread-cli",
        cwd: "/repo",
        kind: "claude-code",
        modelKey: "claude-code/fixture",
      });
      expect(hook.result.current.activeRoom?.modelKey).toBeUndefined();
      expect(hook.result.current.ccModeRequest?.modelKey).toBe("claude-code/fixture");
      const applied = {
        type: "ccRoom.opened",
        roomId: room.id,
        sessionId: "thread-cli",
        status: "running",
        permissionMode: "acceptEdits",
        modelKey: "claude-code/fixture",
        requestId: request.requestId,
      };
      await act(async () => {
        ws.message({ ...applied, roomId: "other-room" });
        ws.message({ ...applied, sessionId: "other-session" });
        ws.message({ ...applied, requestId: "stale" });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom?.modelKey).toBeUndefined();
      expect(hook.result.current.ccModeRequest?.modelKey).toBe("claude-code/fixture");
      await act(async () => {
        ws.message(applied);
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom?.modelKey).toBe("claude-code/fixture");
      expect(hook.result.current.activeRoom?.permissionMode).toBe("acceptEdits");
      expect(hook.result.current.chat).toBe(transcript);
      expect(hook.result.current.ccModeRequest).toBeUndefined();
      await act(async () => {
        hook.result.current.setCcRoomModel!(null);
        await flushMicrotasks();
      });
      const reset = opens().at(-1)!;
      expect(reset.modelKey).toBeNull();
      await act(async () => {
        ws.message({ ...applied, requestId: reset.requestId, modelKey: null });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom?.modelKey).toBeNull();
      expect(hook.result.current.chat).toBe(transcript);
      expect(sent().filter((event) => event.method === "session-v2/sessions/open")).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });

  test("an interrupted three-image input can only be checked by its original phone after reconnect", async () => {
    const { hook, ws, sent } = await openRoom(true);
    const auth = {
      type: "auth.ok",
      device: { id: "device-1", name: "Phone" },
      host: { environmentId: "computer" },
      capabilities: { turnQueue: 1, roomRecovery: 1 },
    };
    const thread = { ...room, sessionId: "thread-cli" };
    const input = {
      expectedRoomId: room.id,
      text: "same",
      attachments: ["r", "g", "b"].map((clientId) => ({
        clientId,
        file: new File([clientId], clientId + ".png", { type: "image/png" }),
      })),
    };
    let original!: Promise<boolean>;
    let uncertain = "";
    try {
      await act(async () => {
        ws.message(auth);
        ws.message({ type: "room.list.ok", rooms: [thread] });
        await flushMicrotasks();
      });
      await act(async () => {
        original = hook.result.current.sendChat({
          ...input,
          onUncertain: (id) => {
            uncertain = id;
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      const first = sent().find((e) => e.type === "room.send");
      expect(first?.attachments).toHaveLength(3);
      expect(first.expectedSessionId).toBe(thread.sessionId);
      const authority = hook.result.current.roomDraftAuthority;
      await act(async () => {
        ws.close();
        await flushMicrotasks();
      });
      expect(await original).toBe(false);
      expect(uncertain).toBe(first.clientMessageId);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const next = FakeWebSocket.instances.at(-1)!;
      const frames = () => next.sent.map((line) => JSON.parse(line));
      await act(async () => {
        next.open();
        next.message({ ...auth, device: { id: "device-2" } });
        next.message({ type: "room.list.ok", rooms: [thread] });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomDraftAuthority).not.toBe(authority);
      expect(await hook.result.current.checkDelivery!("room", room.id, uncertain)).toBe("unknown");
      expect(frames().some((e) => e.type === "room.check")).toBe(false);
      await act(async () => {
        next.message(auth);
        next.message({ type: "room.list.ok", rooms: [thread] });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomDraftAuthority).toBe(authority);
      await act(async () => {
        const read = hook.result.current.checkDelivery!("room", room.id, uncertain);
        await flushMicrotasks();
        const request = frames().findLast((e) => e.type === "room.check");
        expect(request.input).toEqual({
          clientMessageId: uncertain,
          text: "same",
          attachments: first.attachments,
        });
        next.message({
          type: "room.checked",
          requestId: request.requestId,
          roomId: room.id,
          sessionId: thread.sessionId,
          writer: "clear",
          clientMessageId: uncertain,
          delivery: "accepted",
        });
        expect(await read).toBe("accepted");
      });
      expect(
        frames().some((e) => e.type === "room.send" || e.type === "attachment.upload.begin"),
      ).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a room message that no check can settle is given up as a draft and frees the room's settings", async () => {
    const { hook, ws, sent } = await openRoom(true);
    const auth = {
      type: "auth.ok",
      device: { id: "device-1", name: "Phone" },
      host: { environmentId: "computer" },
      capabilities: { roomRecovery: 1 },
    };
    const thread = { ...room, sessionId: "thread-cli" };
    const composer = new MobileMessageDraft();
    composer.edit("same");
    composer.addAttachments([
      { clientId: "picture", file: new File(["r"], "r.png", { type: "image/png" }) },
    ]);
    const state = () => [composer.text, composer.attachments.length, composer.locked];
    const send = async () => {
      void composer.send(hook.result.current.sendChat, room.id, () => {}, undefined, "room");
      await new Promise((resolve) => setTimeout(resolve, 15));
    };
    try {
      await act(async () => {
        ws.message(auth);
        ws.message({ type: "room.list.ok", rooms: [thread] });
        await flushMicrotasks();
      });
      await act(send);
      const first = sent().find((event) => event.type === "room.send");
      await act(async () => {
        ws.close();
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const next = FakeWebSocket.instances.at(-1)!;
      const frames = (type: string) =>
        next.sent.map((line) => JSON.parse(line)).filter((event) => event.type === type);
      await act(async () => {
        next.open();
        next.message(auth);
        next.message({ type: "room.list.ok", rooms: [thread] });
        await flushMicrotasks();
      });
      // The computer comes first: nothing is offered before it was asked.
      expect([state(), composer.undecided]).toEqual([["same", 1, true], false]);
      await act(async () => {
        const read = composer.verify(hook.result.current.checkDelivery, "room", room.id, () => {});
        await flushMicrotasks();
        next.message({
          type: "room.checked",
          requestId: frames("room.check").at(-1).requestId,
          roomId: room.id,
          sessionId: thread.sessionId,
          writer: "clear",
          clientMessageId: first.clientMessageId,
          delivery: "unknown",
        });
        await read;
      });
      expect([state(), composer.undecided]).toEqual([["same", 1, true], true]);
      const changeMode = () =>
        act(async () => {
          hook.result.current.setCcRoomPermissionMode!("default");
          await flushMicrotasks();
        });
      const before = frames("ccRoom.openSession").length;
      await changeMode();
      expect(frames("ccRoom.openSession")).toHaveLength(before);

      await act(async () => composer.keepAsDraft());

      expect([state(), composer.undecided]).toEqual([["same", 1, false], false]);
      // A late answer to the message that was given up is not about this draft.
      await act(async () => {
        next.message({
          type: "room.accepted",
          roomId: room.id,
          clientMessageId: first.clientMessageId,
        });
        await flushMicrotasks();
      });
      expect(state()).toEqual(["same", 1, false]);
      expect(frames("room.send")).toEqual([]);
      await act(send);
      const [again, ...more] = frames("room.send");
      expect(more).toEqual([]);
      expect(again).toMatchObject({ text: "same", attachments: [{ clientId: "picture" }] });
      expect(again.clientMessageId).not.toBe(first.clientMessageId);
      await act(async () => {
        next.message({
          type: "room.accepted",
          roomId: room.id,
          clientMessageId: again.clientMessageId,
        });
        await flushMicrotasks();
      });
      expect(composer.empty).toBe(true);
      await changeMode();
      expect(frames("ccRoom.openSession")).toHaveLength(before + 1);
    } finally {
      await hook.unmount();
    }
  });

  test("reconnecting a CLI room explicitly fetches its pending turns", async () => {
    const { hook, ws } = await openRoom(true);
    try {
      await act(async () => {
        ws.close();
        await flushMicrotasks();
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const next = FakeWebSocket.instances.at(-1)!;
      await act(async () => {
        next.open();
        next.message({ type: "auth.ok", capabilities: { turnQueue: 1 } });
        await flushMicrotasks();
      });
      expect(
        next.sent.map((line) => JSON.parse(line)).filter((event) => event.type === "queue.sync"),
      ).toEqual([{ type: "queue.sync", target: { kind: "room", roomId: room.id } }]);
    } finally {
      await hook.unmount();
    }
  });

  for (const setting of ["model", "permission"] as const)
    test(`CLI ${setting} confirmation blocks sending and queue admission without consuming the draft`, async () => {
      const { hook, ws, sent } = await openRoom(true);
      const file = new File([new Uint8Array(256 * 1024 + 1)], "held.png", { type: "image/png" });
      const draft = { text: "keep this draft", attachments: [{ clientId: "held-image", file }] };
      try {
        await act(async () => {
          ws.message({
            type: "auth.ok",
            device: { id: "device-1", name: "Phone" },
            capabilities: { ccRoomModelSelection: 1, turnQueue: 1 },
          });
          ws.message({
            type: "runtime.models.ok",
            models: [
              {
                key: "claude-code/fixture",
                label: "Fixture",
                kind: "claude-code",
                provider: "claude-code",
                maxContextTokens: 100,
              },
            ],
          });
          await flushMicrotasks();
        });
        await act(async () => {
          if (setting === "model") hook.result.current.setCcRoomModel!("claude-code/fixture");
          else hook.result.current.setCcRoomPermissionMode!("default");
          await flushMicrotasks();
        });
        expect(hook.result.current.ccModeRequest?.switching).toBe(true);
        const before = sent().length;
        await act(async () => {
          expect(await hook.result.current.sendChat(draft)).toBe(false);
          await flushMicrotasks();
        });
        expect(sent()).toHaveLength(before);
        expect(hook.result.current.notice).toContain("设置确认");
        expect(draft.text).toBe("keep this draft");
        expect(draft.attachments[0]!.file).toBe(file);
        expect(hook.result.current.ccModeRequest?.switching).toBe(true);
      } finally {
        await hook.unmount();
      }
    });

  test("CLI attachment preparation, admission wait and uncertain delivery fence local model and permission changes", async () => {
    const { hook, ws, sent } = await openRoom(true);
    const puts: string[] = [];
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async (url: string) => {
        puts.push(url);
        return new Response(null, { status: 201 });
      },
      writable: true,
    });
    const draft = {
      text: "send with current settings",
      attachments: [
        {
          clientId: "room-image",
          file: new File([new Uint8Array(256 * 1024 + 1)], "large.png", { type: "image/png" }),
        },
      ],
    };
    let delivery!: Promise<boolean>;
    try {
      await act(async () => {
        ws.message({
          type: "runtime.models.ok",
          models: [
            {
              key: "claude-code/fixture",
              label: "Fixture",
              kind: "claude-code",
              provider: "claude-code",
              maxContextTokens: 100,
            },
          ],
        });
        await flushMicrotasks();
        delivery = hook.result.current.sendChat(draft);
        await flushMicrotasks();
      });
      const requests = () => sent().filter((event) => event.type === "ccRoom.openSession").length;
      const before = requests();
      const trySwitch = async () =>
        act(async () => {
          hook.result.current.setCcRoomModel!("claude-code/fixture");
          hook.result.current.setCcRoomPermissionMode!("default");
          await flushMicrotasks();
          expect(requests()).toBe(before);
          expect(hook.result.current.ccModeRequest).toBeUndefined();
        });
      await trySwitch();
      expect(sent().filter((event) => event.type === "room.send")).toHaveLength(0);
      await act(async () => {
        ws.message({
          type: "attachment.upload.ready",
          clientId: "room-image",
          uploadId: "room-upload",
          putUrl: "/api/mobile/uploads/room-fixture",
          expiresAt: Date.now() + 10000,
        });
        await flushMicrotasks();
      });
      expect(puts).toEqual(["/api/mobile/uploads/room-fixture"]);
      const message = sent().findLast((event) => event.type === "room.send")!;
      expect(message.text).toBe(draft.text);
      await trySwitch();
      await act(async () => {
        ws.message({
          type: "room.error",
          roomId: room.id,
          clientMessageId: message.clientMessageId,
          uncertain: true,
          message: "fixture uncertain",
        });
        expect(await delivery).toBe(false);
      });
      await trySwitch();
      await act(async () => {
        delivery = hook.result.current.sendChat({
          ...draft,
          clientMessageId: message.clientMessageId,
        });
        await flushMicrotasks();
        ws.message({
          type: "room.accepted",
          roomId: room.id,
          clientMessageId: message.clientMessageId,
        });
        expect(await delivery).toBe(true);
        hook.result.current.setCcRoomModel!("claude-code/fixture");
        await flushMicrotasks();
      });
      expect(requests()).toBe(before + 1);
      expect(sent().filter((event) => event.type === "room.send")).toHaveLength(1);
      expect(sent().filter((event) => event.type === "attachment.upload.begin")).toHaveLength(1);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });

  test("CLI model switching refuses legacy Hosts and an observing room", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      const count = () => sent().filter((event) => event.type === "ccRoom.openSession").length;
      const before = count();
      await act(async () => {
        hook.result.current.setCcRoomModel!("claude-code/fixture");
        await flushMicrotasks();
      });
      expect(hook.result.current.ccRoomModelSelection).toBe(false);
      expect(count()).toBe(before);
      expect(hook.result.current.notice).toContain("更新桌面端");
      await act(async () => {
        ws.message({
          type: "auth.ok",
          device: { id: "device-1", name: "Phone" },
          capabilities: { ccRoomModelSelection: 1 },
        });
        ws.message({ type: "room.list.ok", rooms: [{ ...room, observing: true }] });
        await flushMicrotasks();
        hook.result.current.setCcRoomModel!("claude-code/fixture");
        await flushMicrotasks();
      });
      expect(count()).toBe(before);
      expect(hook.result.current.ccModeRequest).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("CLI history loads the full catalog and ignores a delayed default-window response", async () => {
    const { hook, ws, sent } = await openRoom();
    const row = (sessionId: string) => ({
      sessionId,
      cwd: "/repo",
      firstMessage: sessionId,
      lastModified: 1,
      messageCount: 1,
    });
    try {
      await act(async () => {
        ws.message({
          type: "ccRoom.listSessions.ok",
          cwd: "/repo",
          kind: "claude-code",
          sessions: [row("recent")],
          total: 2,
          all: false,
        });
        await flushMicrotasks();
        hook.result.current.loadAllCcSessions!();
        await flushMicrotasks();
      });
      expect(sent().at(-1)).toMatchObject({
        type: "ccRoom.listSessions",
        cwd: "/repo",
        kind: "claude-code",
        all: true,
      });
      await act(async () => {
        ws.message({
          type: "ccRoom.listSessions.ok",
          cwd: "/repo",
          kind: "claude-code",
          sessions: [row("recent"), row("old")],
          total: 2,
          all: true,
        });
        ws.message({
          type: "ccRoom.listSessions.ok",
          cwd: "/repo",
          kind: "claude-code",
          sessions: [row("recent")],
          total: 2,
          all: false,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.ccSessions.map((item) => item.sessionId)).toEqual([
        "recent",
        "old",
      ]);
      expect(hook.result.current.ccSessionsTotal).toBe(2);
      expect(hook.result.current.loading.ccSessions).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a multi-question CLI approval keeps every question for one response", async () => {
    const { hook, approval } = await openRoom();
    try {
      const question = (text: string) => ({ question: text, options: ["A"], multiSelect: false });
      await act(async () => {
        approval("ask-many", {
          ...question("First?"),
          questions: [question("First?"), question("Second?")],
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals[0]?.questions?.map((q) => q.question)).toEqual([
        "First?",
        "Second?",
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("a CLI approval response that cannot be sent keeps its card for retry", async () => {
    const { hook, ws, sent, approval } = await openRoom();
    try {
      await act(async () => {
        approval("read-1");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["read-1"]);
      const responses = () => sent().filter((event) => event.type === "ccRoom.respondApproval");
      // The socket is already closing while the UI still renders as online.
      ws.readyState = 2;
      await act(async () => {
        hook.result.current.respondCcApproval(room.id, "read-1", { behavior: "allow" });
        await flushMicrotasks();
      });
      expect(responses()).toEqual([]);
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["read-1"]);
      expect(hook.result.current.notice).toBeTruthy();

      ws.readyState = FakeWebSocket.OPEN;
      await act(async () => {
        hook.result.current.respondCcApproval(room.id, "read-1", { behavior: "allow" });
        await flushMicrotasks();
      });
      expect(responses()).toHaveLength(1);
      expect(hook.result.current.approvals).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("leaving a CLI room drops its approval cards so they cannot block other work", async () => {
    const { hook, approval } = await openRoom();
    try {
      await act(async () => {
        approval("read-1");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => a.roomId)).toEqual([room.id]);
      await act(async () => {
        hook.result.current.leaveRoom();
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom).toBeUndefined();
      expect(hook.result.current.approvals).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("reopening a CLI room shows the approvals the host replays for it", async () => {
    const { hook, ws, approval } = await openRoom();
    try {
      await act(async () => {
        approval("read-1");
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectSession("native-b");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
      await act(async () => {
        hook.result.current.openCcSession("thread-cli", "/repo", "bypassPermissions");
        await flushMicrotasks();
        // Main answers the open, then replays the request the CLI still waits on.
        ws.message({
          type: "ccRoom.opened",
          roomId: room.id,
          sessionId: "thread-cli",
          status: "running",
        });
        approval("read-1");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => [a.roomId, a.requestId])).toEqual([
        [room.id, "read-1"],
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("a late or unrequested CLI open reply cannot replace a newer selection", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectProject("/repo");
        hook.result.current.openCcSession("thread-late", "/repo", "default");
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectSession("native-newer");
        await flushMicrotasks();
      });
      await act(async () => {
        for (const [roomId, sessionId] of [
          ["room-late", "thread-late"],
          ["room-other-tab", "thread-other-tab"],
        ]) {
          ws.message({ type: "ccRoom.opened", roomId, sessionId, status: "running" });
        }
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("native-newer");
      expect(hook.result.current.activeRoom).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("a CLI room reports the mode it runs in and never changes the native mode", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      expect(hook.result.current.activeRoomId).toBe(room.id);
      expect(hook.result.current.activeRoom?.permissionMode).toBe("bypassPermissions");
      await act(async () => {
        hook.result.current.setPermissionMode("default");
        await flushMicrotasks();
      });
      expect(sent().filter((event) => event.type === "permission.setMode")).toEqual([]);

      // Reopening in another mode restarts the CLI; the reply carries the mode
      // in effect so stale room metadata is never shown meanwhile.
      await act(async () => {
        hook.result.current.openCcSession("thread-cli", "/repo", "acceptEdits");
        ws.message({
          type: "ccRoom.opened",
          roomId: room.id,
          sessionId: "thread-cli",
          status: "running",
          permissionMode: "acceptEdits",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom?.permissionMode).toBe("acceptEdits");
    } finally {
      await hook.unmount();
    }
  });

  test("a Host bypass card for this tab's pending open shows before the room exists; a refusal is reported and late replies are ignored", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((payload) => JSON.parse(payload));
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectProject("/repo");
        hook.result.current.openCcSession("thread-new", "/repo", "bypassPermissions");
        await flushMicrotasks();
      });
      const open = sent().findLast((event) => event.type === "ccRoom.openSession");
      expect(open).toMatchObject({ sessionId: "thread-new", mode: "bypassPermissions" });
      expect(typeof open.requestId).toBe("string");
      expect(hook.result.current.ccModeRequest).toEqual({
        mode: "bypassPermissions",
        switching: false,
      });
      const card = (requestId: string, openRequestId: string) =>
        ws.message({
          type: "ccRoom.approvalRequest",
          roomId: "room_reserved_1",
          req: {
            requestId,
            toolName: "CodeShellRoomPermissionMode",
            displayName: "Claude Code 切换为全放行（高风险）",
            input: { cwd: "/repo" },
            description: "Claude Code 将以 bypassPermissions 运行",
            purpose: "room-permission-mode",
            modeChange: {
              sessionId: "thread-new",
              kind: "claude-code",
              cwd: "/repo",
              toMode: "bypassPermissions",
              openRequestId,
            },
          },
        });
      await act(async () => {
        card("room-mode-other", "another-tab-request");
        card("room-mode-mine", open.requestId);
        // An ordinary CLI tool approval for a room this tab is not viewing.
        ws.message({
          type: "ccRoom.approvalRequest",
          roomId: "room_reserved_1",
          req: { requestId: "read-1", toolName: "Read", input: {} },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoomId).toBeUndefined();
      expect(hook.result.current.approvals.map((a) => [a.requestId, a.purpose, a.risk])).toEqual([
        ["room-mode-mine", "room-permission-mode", "high"],
      ]);

      await act(async () => {
        ws.message({
          type: "room.error",
          requestId: open.requestId,
          message: "全放行未获批准，权限模式未更改（已拒绝）。",
        });
        ws.message({
          type: "ccRoom.approvalResolved",
          roomId: "room_reserved_1",
          requestId: "room-mode-mine",
          decision: { behavior: "deny", message: "denied by user" },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.notice).toContain("未获批准");
      expect(hook.result.current.ccModeRequest).toBeUndefined();
      expect(hook.result.current.approvals).toEqual([]);

      // A reply to the already-settled request cannot navigate afterwards.
      await act(async () => {
        ws.message({
          type: "ccRoom.opened",
          roomId: "room_reserved_1",
          sessionId: "thread-new",
          status: "running",
          permissionMode: "bypassPermissions",
          requestId: open.requestId,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoomId).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("switching the viewed CLI room's mode keeps the conversation and shows only the Host-applied mode", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      const subscriptions = () =>
        sent().filter((event) => event.method === "session-v2/sessions/open").length;
      const subscribedBefore = subscriptions();
      await act(async () => {
        hook.result.current.setCcRoomPermissionMode!("acceptEdits");
        await flushMicrotasks();
      });
      const first = sent().findLast((event) => event.type === "ccRoom.openSession");
      expect(first).toMatchObject({
        sessionId: "thread-cli",
        cwd: "/repo",
        mode: "acceptEdits",
        kind: "claude-code",
      });
      expect(hook.result.current.ccModeRequest).toEqual({ mode: "acceptEdits", switching: true });
      // Until the Host confirms, the running mode is what is shown.
      expect(hook.result.current.activeRoom?.permissionMode).toBe("bypassPermissions");

      // A busy room refuses: nothing changes, the reason is visible.
      await act(async () => {
        ws.message({
          type: "room.error",
          requestId: first.requestId,
          message: "该 CLI 会话仍有任务在运行或排队，请先停止或等待完成后再切换权限模式。",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.notice).toContain("仍有任务在运行");
      expect(hook.result.current.activeRoom?.permissionMode).toBe("bypassPermissions");
      expect(hook.result.current.activeRoomId).toBe(room.id);

      await act(async () => {
        hook.result.current.setCcRoomPermissionMode!("default");
        await flushMicrotasks();
      });
      const second = sent().findLast((event) => event.type === "ccRoom.openSession");
      await act(async () => {
        // The reply to the refused request is stale and must not apply.
        ws.message({
          type: "ccRoom.opened",
          roomId: room.id,
          sessionId: "thread-cli",
          status: "running",
          permissionMode: "acceptEdits",
          requestId: first.requestId,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom?.permissionMode).toBe("bypassPermissions");
      expect(hook.result.current.ccModeRequest).toEqual({ mode: "default", switching: true });
      await act(async () => {
        ws.message({
          type: "ccRoom.opened",
          roomId: room.id,
          sessionId: "thread-cli",
          status: "running",
          permissionMode: "default",
          changed: true,
          requestId: second.requestId,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoomId).toBe(room.id);
      expect(hook.result.current.activeRoom?.permissionMode).toBe("default");
      expect(hook.result.current.ccModeRequest).toBeUndefined();
      // Same conversation: no reset, no second transcript subscription.
      expect(subscriptions()).toBe(subscribedBefore);
    } finally {
      await hook.unmount();
    }
  });

  test("Stop in a running CLI room stops that room instead of a native session", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      await act(async () => {
        hook.result.current.stopRun();
        await flushMicrotasks();
      });
      expect(sent().filter((event) => event.type === "run.stop")).toEqual([]);
      expect(sent()).toContainEqual({ type: "room.close", roomId: room.id });

      await act(async () => {
        ws.message({ type: "room.closed", roomId: room.id });
        await flushMicrotasks();
      });
      expect(hook.result.current.chat.run).not.toBe("running");
      expect(hook.result.current.activeRoom).toMatchObject({ id: room.id, open: false });
    } finally {
      await hook.unmount();
    }
  });

  const other = { ...room, id: "room-other", name: "Other", sessionId: "thread-other" };

  test("a fresh phone discovers a never-opened room approval and drops decisions missed offline", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      expect(sent()).toContainEqual({ type: "room.list", includePendingApprovals: true });
      const snapshot = (ids: string[]) =>
        ws.message({
          type: "room.list.ok",
          rooms: [
            { ...room, pendingApprovalIds: [] },
            { ...other, pendingApprovalIds: ids },
          ],
        });
      await act(async () => {
        snapshot(["offline", "offline-2"]);
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention?.[0]?.approvalIds).toEqual(["offline", "offline-2"]);
      expect(hook.result.current.approvals).toEqual([]);
      // A legacy broadcast supplies room metadata only. It must not clear the snapshot.
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [room, other] });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention?.[0]?.approvalIds).toHaveLength(2);
      await act(async () => {
        snapshot(["offline-2"]);
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention?.[0]?.approvalIds).toEqual(["offline-2"]);
      await act(async () => {
        snapshot([]);
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("reviewing an unopened CLI approval reads one card, ignores stale replies and sends once", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      const review = () => hook.result.current.roomApprovalReview!;
      const post = async (event: Parameters<typeof ws.message>[0]) => {
        await act(async () => {
          ws.message(event);
          await flushMicrotasks();
        });
      };
      const last = () => sent().findLast((e) => e.type === "ccRoom.inspectApproval");
      await post({
        type: "room.list.ok",
        rooms: [
          { ...room, pendingApprovalIds: [] },
          { ...other, pendingApprovalIds: ["a", "b"] },
        ],
      });
      const opens = sent().filter((e) => e.type === "ccRoom.openSession").length;
      await act(async () => {
        review().inspect(other.id, "a");
        await flushMicrotasks();
      });
      const a = last();
      await act(async () => {
        review().inspect(other.id, "b");
        await flushMicrotasks();
      });
      const b = last();
      const payload = (req: typeof a) => ({
        ...req,
        type: "ccRoom.inspectedApproval",
        req: { requestId: req.requestId, toolName: "Read", input: { file_path: "sample" } },
      });
      await post(payload(a));
      expect(review().review?.status).toBe("loading");
      await post(payload(b));
      // Two CLIs may reuse the same request id. Resolving the reviewed card
      // must leave the visible conversation's own request answerable.
      await post({
        type: "ccRoom.approvalRequest",
        roomId: room.id,
        req: { requestId: "b", toolName: "Read", input: {} },
      });
      expect(review().review?.card).toMatchObject({
        roomId: other.id,
        requestId: "b",
        toolName: "Read",
      });
      expect(hook.result.current.approvals).toMatchObject([{ roomId: room.id, requestId: "b" }]);
      await act(async () => {
        review().respond(room.id, "b", { behavior: "allow" });
        review().respond(other.id, "b", { behavior: "deny", message: "declined" });
        review().respond(other.id, "b", { behavior: "allow" });
        await flushMicrotasks();
      });
      expect(sent().filter((e) => e.type === "ccRoom.respondApproval")).toEqual([
        {
          type: "ccRoom.respondApproval",
          roomId: other.id,
          requestId: "b",
          decision: { behavior: "deny", message: "declined" },
        },
      ]);
      await post({
        type: "ccRoom.approvalResolved",
        roomId: room.id,
        requestId: "other-request",
        decision: { behavior: "deny", message: "different room" },
      });
      expect(review().review?.status).toBe("sending");
      await post({
        type: "ccRoom.approvalResolved",
        roomId: other.id,
        requestId: "b",
        decision: { behavior: "deny", message: "declined" },
      });
      expect(review().review).toBeUndefined();
      expect(hook.result.current.approvals).toMatchObject([{ roomId: room.id, requestId: "b" }]);
      expect(hook.result.current.activeRoomId).toBe(room.id);
      expect(sent().filter((e) => e.type === "ccRoom.openSession")).toHaveLength(opens);
    } finally {
      await hook.unmount();
    }
  });

  test("approvals of a room not being viewed become a bounded badge until resolved", async () => {
    const { hook, ws } = await openRoom();
    const otherApproval = (requestId: string) =>
      ws.message({
        type: "ccRoom.approvalRequest",
        roomId: other.id,
        req: { requestId, toolName: "Bash", input: { command: "ls" } },
      });
    try {
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [room, other] });
        otherApproval("o-1");
        otherApproval("o-1"); // Host replay of the same pending request
        otherApproval("o-2");
        await flushMicrotasks();
      });
      // Never answerable from the room being viewed.
      expect(hook.result.current.approvals).toEqual([]);
      expect(hook.result.current.roomAttention).toEqual([
        expect.objectContaining({
          roomId: other.id,
          sessionId: "thread-other",
          kind: "claude-code",
          approvalIds: ["o-1", "o-2"],
          unread: false,
        }),
      ]);
      await act(async () => {
        ws.message({
          type: "ccRoom.approvalResolved",
          roomId: other.id,
          requestId: "o-1",
          decision: { behavior: "deny", message: "x" },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention?.[0]?.approvalIds).toEqual(["o-2"]);
      await act(async () => {
        ws.message({ type: "room.closed", roomId: other.id });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention).toEqual([]);
      await act(async () => {
        for (let index = 0; index < 30; index += 1) otherApproval(`many-${index}`);
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention?.[0]?.approvalIds).toHaveLength(20);
      expect(hook.result.current.roomAttention?.[0]?.approvalIds.at(-1)).toBe("many-29");
    } finally {
      await hook.unmount();
    }
  });

  test("a failed approval response restores that room's card with the Host's reason", async () => {
    const { hook, ws, approval } = await openRoom();
    try {
      await act(async () => {
        approval("a-1");
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.respondCcApproval(room.id, "a-1", {
          behavior: "allow",
          updatedInput: {},
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
      await act(async () => {
        ws.message({
          type: "room.error",
          roomId: room.id,
          approvalRequestId: "a-1",
          message: "bridge unavailable",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([
        expect.objectContaining({ requestId: "a-1", roomId: room.id, error: "bridge unavailable" }),
      ]);
      expect(hook.result.current.notice).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("taking over an observed CLI session shows a refusal on its card, then makes the room writable", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [{ ...room, open: false, observing: true }] });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoom?.observing).toBe(true);
      await act(async () => {
        hook.result.current.takeOverCcRoom!();
        await flushMicrotasks();
      });
      const first = sent().findLast((event) => event.type === "ccRoom.takeOver");
      expect(first).toMatchObject({
        roomId: room.id,
        sessionId: "thread-cli",
        cwd: "/repo",
        kind: "claude-code",
      });
      expect(hook.result.current.ccModeRequest).toMatchObject({ takeOver: true });
      await act(async () => {
        ws.message({
          type: "room.error",
          roomId: room.id,
          requestId: first.requestId,
          message: "无法接管：该外部会话正由后台任务使用",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.ccTakeOverError).toBe("无法接管：该外部会话正由后台任务使用");
      expect(hook.result.current.notice).toBeUndefined();
      expect(hook.result.current.ccModeRequest).toBeUndefined();
      expect(hook.result.current.activeRoom?.observing).toBe(true);

      await act(async () => {
        hook.result.current.takeOverCcRoom!();
        await flushMicrotasks();
      });
      const second = sent().findLast((event) => event.type === "ccRoom.takeOver");
      expect(second.requestId).not.toBe(first.requestId);
      expect(hook.result.current.ccTakeOverError).toBeUndefined();
      await act(async () => {
        ws.message({
          type: "ccRoom.opened",
          roomId: room.id,
          sessionId: "thread-cli",
          status: "running",
          permissionMode: "default",
          modelKey: null,
          changed: true,
          requestId: second.requestId,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoomId).toBe(room.id);
      expect(hook.result.current.activeRoom).toMatchObject({
        observing: false,
        open: true,
        permissionMode: "default",
      });
      expect(hook.result.current.ccModeRequest).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

});

describe("remote subagents", () => {
  const list = "session-v2/items/list";
  const base = {
    turnId: "turn",
    ordinal: 1,
    updatedOrdinal: 1,
    ordinalInFrame: 0,
    status: "inProgress",
    source: { channel: "native" },
  };
  const child = {
    ...base,
    type: "subAgent",
    itemId: "agent",
    agentKind: "native",
    description: "Explorer",
    childCount: 2,
  };
  const item = {
    ...base,
    type: "agentMessage",
    parentItemId: "agent",
    itemId: "a",
    text: { text: "child output" },
  };
  const control = {
    itemId: "agent",
    parentSessionId: "parent",
    childSessionId: "resumed-child",
    attempt: crypto.randomUUID(),
    canStop: true,
    canGuide: true,
  };
  async function mount() {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.rows = [v3Row("parent")];
    host.answers["session-v2/sessions/open"] = () => ({
      result: {
        ...v3Opened(host.rows[0]!).result,
        pending: { questions: [], approvals: [], subagents: [control] },
      },
    });
    host.answers[list] = ({ parentItemId, cursor }) => ({
      result: !parentItemId
        ? { data: [child] }
        : cursor
          ? { data: [{ ...item, itemId: "b", ordinalInFrame: 1 }] }
          : { data: [item], nextCursor: "next" },
    });
    const agents = () => hook.result.current.subagents!;
    const run = async (action: () => unknown) =>
      act(async () => {
        action();
        await host.drain(() => new Promise((resolve) => setTimeout(resolve, 0)));
      });
    await run(() => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId });
    });
    await run(() => hook.result.current.selectSession("parent"));
    await run(() => agents().open("parent", "agent"));
    const view = () => {
      const v = agents().view;
      if (v?.kind !== "session") throw new Error("missing child view");
      return v;
    };
    return { agents, run, view, ws, host, hook };
  }
  test("child detail pages use the parent item id and back returns to the typed list", async () => {
    const { hook, run, view, host, agents } = await mount();
    try {
      expect(view().transcript?.items).toEqual([item]);
      await run(agents().more);
      expect(view().transcript?.items.map((i) => i.itemId)).toEqual(["a", "b"]);
      expect(host.reads(list).at(-1)?.params).toMatchObject({
        sessionId: "parent",
        parentItemId: "agent",
        cursor: "next",
        deferOutput: true,
      });
      await run(agents().back);
      expect(view().catalog).toEqual([{ id: "agent", title: "Explorer", status: "active" }]);
      expect(view().control).toBeUndefined();
      await run(agents().back);
      expect(agents().view).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });
  test("the list is every sub-agent however far apart, and empties on a refused read", async () => {
    const { hook, run, view, host, agents } = await mount();
    try {
      host.answers[list] = ({ type, parentItemId }) => ({
        result: parentItemId
          ? { data: [item] }
          : type === "subAgent"
            ? {
                data: [
                  child,
                  { ...child, itemId: "late", description: "Late", status: "completed" },
                ],
              }
            : { data: [], nextCursor: "commands" },
      });
      await run(agents().back);
      const names = () => view().catalog.map(({ id, status }) => [id, status]);
      expect(names()).toEqual([
        ["agent", "active"],
        ["late", "completed"],
      ]);
      expect(view().nextCursor).toBeUndefined();
      await run(agents().refresh);
      expect(names()).toHaveLength(2);
      host.answers[list] = () => v3Error(-32010, "withdrawn");
      await run(agents().refresh);
      const last = agents().view;
      expect(last?.kind === "session" ? last.catalog : []).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });
  for (const action of ["guide", "stop"] as const) {
    test(
      action + " uses only the matching live attempt and ignores late or foreign replies",
      async () => {
        const { hook, run, view, ws, agents } = await mount();
        try {
          expect(view().control).toEqual(control);
          await run(() => {
            expect(agents().act("other", action, "hello")).toBe(false);
            expect(agents().act(control.attempt, action, "hello")).toBe(true);
            expect(agents().act(control.attempt, action, "hello")).toBe(false);
          });
          const commands = ws.sent
            .map((line) => JSON.parse(line))
            .filter((f) => f.type === "session.subagentControl");
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            action,
            sessionId: "resumed-child",
            parentSessionId: "parent",
            attempt: control.attempt,
          });
          const reply = {
            ...commands[0],
            type: "session.subagentControl.ok",
            status: action === "stop" ? "stopping" : "queued",
          };
          await run(() => ws.message({ ...reply, sessionId: "elsewhere" }));
          expect(view().pendingControl).toBe(reply.requestId);
          await run(() => ws.message(reply));
          expect(view().controlStatus).toBe(reply.status);
          expect(view().control).toBeUndefined();
          await run(() => ws.message({ ...reply, status: "stale" }));
          expect(view().controlStatus).toBe(reply.status);
        } finally {
          await hook.unmount();
        }
      },
    );
    test("a refused read retires " + action + " and its pending reply", async () => {
      const { hook, run, view, ws, agents, host } = await mount();
      try {
        await run(() => agents().act(control.attempt, action, "hello"));
        const requestId = view().pendingControl;
        host.answers[list] = () => v3Error(-32603, "refused");
        await run(agents().refresh);
        expect(view().transcriptError).toBeDefined();
        expect(view().transcript).toBeUndefined();
        expect(view().control).toBeUndefined();
        const before = host.reads(list).length;
        await run(() =>
          ws.message({
            type: "session.subagentControl.ok",
            requestId,
            parentSessionId: "parent",
            sessionId: "resumed-child",
            status: "queued",
          }),
        );
        expect(host.reads(list)).toHaveLength(before);
        expect(view().controlStatus).toBeUndefined();
      } finally {
        await hook.unmount();
      }
    });
  }
  test("a late detail cannot resurrect history after a refused directory read", async () => {
    const { hook, run, view, host, agents } = await mount();
    try {
      host.answers[list] = () => undefined;
      await run(agents().refresh);
      const late = host.pending(list)[0]!;
      host.answers[list] = () => v3Error(-32603, "refused");
      await run(agents().back);
      await run(() => host.reply(late, { result: { data: [item] } }));
      expect(view().listError).toBeDefined();
      expect(view().catalog).toEqual([]);
      expect(view().control).toBeUndefined();
      expect(view().transcript).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });
});

test("an external Goal consent reaches the native workbench on its selected connection", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp({ externalGoalConsent: true }));
  const ws = FakeWebSocket.instances[0]!;
  const host = new V3Host(ws);
  host.rows = [v3Row("codex-fixture", { runtime: "codex" })];
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const question = {
    requestId: "current-question",
    goalId: "goal",
    revision: 2,
    text: "允许写入临时夹具吗？",
  };
  let selectionId: string;
  try {
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1" },
        sessionReadHostId: v3HostId,
        capabilities: { externalGoalConsent: 1 },
      });
      await host.drain(settle);
      hook.result.current.selectSession("codex-fixture");
      // The viewer binding follows the successful Session open.
      await host.drain(settle);
      const selection = ws.sent
        .map((line) => JSON.parse(line))
        .findLast((event) => event.type === "session.select");
      selectionId = selection?.goalConsentId;
      expect(selectionId).toBeDefined();
      ws.message({
        type: "goal.consent.state",
        sessionId: "codex-fixture",
        selectionId,
        consent: question,
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.goalConsent).toMatchObject(question);
    const reply = hook.result.current.replyGoalConsent!;
    await act(async () => {
      reply(question.requestId, "disagree");
      reply(question.requestId, "agree");
    });
    expect(
      ws.sent.map((line) => JSON.parse(line)).filter((e) => e.type === "goal.consent.reply"),
    ).toEqual([
      {
        type: "goal.consent.reply",
        sessionId: "codex-fixture",
        selectionId,
        requestId: question.requestId,
        goalId: question.goalId,
        revision: question.revision,
        decision: "disagree",
      },
    ]);
    await act(async () => {
      ws.message({
        type: "goal.consent.state",
        sessionId: "codex-fixture",
        selectionId,
        consent: null,
      });
    });
    expect(hook.result.current.goalConsent).toBeUndefined();
  } finally {
    await hook.unmount();
  }
});

describe("versioned remote Goal controls", () => {
  async function goalFixture(capable = true) {
    setupBrowser();
    const hook = await renderHook(() => {
      const app = useRemoteApp();
      return { app, controller: useDesktopController(app, undefined, () => {}) };
    });
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    const host = new V3Host(ws, true);
    host.rows = [v3Row("goal-session")];
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const auth = {
      type: "auth.ok",
      device: { id: "device-1" },
      sessionReadHostId: v3HostId,
      capabilities: capable ? { goalControls: 1 } : {},
    };
    await act(async () => {
      ws.open();
      ws.message(auth);
      await host.drain(settle);
      hook.result.current.app.selectSession("goal-session");
      await host.drain(settle);
    });
    let n = 0;
    /** The Session's own pushed status and a durable write (watermark) on its body subscription. */
    const progress = (watermark: number, runState: "idle" | "running") =>
      act(async () => {
        const subscriptionId = "body";
        host.notify("session-v2/session/status", {
          subscriptionId,
          n: ++n,
          status: {
            sessionId: "goal-session",
            runState,
            pending: { questions: [], approvals: [] },
          },
        });
        host.notify("session-v2/synchronized", { subscriptionId, n: ++n, watermark });
        await host.drain(settle);
      });
    return { hook, ws, sent, progress, auth };
  }

  test("cold Goal snapshot keeps identity and paused state; actual Continue button sends CAS resume", async () => {
    const { hook, ws, sent } = await goalFixture();
    try {
      const read = sent().findLast((e) => e.type === "goal.get");
      expect(read).toBeDefined();
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: read.requestId,
          ok: true,
          goal: { objective: "finish", goalId: "original", revision: 7, paused: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.chat).toMatchObject({
        goalId: "original",
        goalRevision: 7,
        goalPaused: true,
      });
      const actions = hook.result.current.controller.goalActions as any;
      const resume = actions.props.children[0];
      expect(resume.props.children).toBe("恢复目标");
      await act(async () => {
        resume.props.onClick();
        await flushMicrotasks();
      });
      expect(sent().findLast((e) => e.type.startsWith("goal."))).toMatchObject({
        type: "goal.update",
        sessionId: "goal-session",
        paused: false,
        expectedGoalId: "original",
        expectedRevision: 7,
      });
      expect(sent().some((e) => e.type === "chat.send" || e.type === "goal.extend")).toBe(false);
      await act(async () => {
        ws.message({ type: "goal.extended", sessionId: "goal-session", ok: true });
        ws.message({ type: "goal.cleared", sessionId: "goal-session", ok: true, cleared: true });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.goalControlBusy).toBe(true);
      expect(hook.result.current.app.chat.goalId).toBe("original");
      const request = sent().findLast((e) => e.type === "goal.update");
      await act(async () => {
        ws.message({
          type: "goal.updated",
          sessionId: "goal-session",
          requestId: request.requestId,
          ok: true,
          goal: { objective: "finish", goalId: "original", revision: 8, paused: false },
        });
        await flushMicrotasks();
      });
      const count = sent().filter((e) => e.type === "goal.update").length;
      await act(async () => {
        hook.result.current.app.selectSession("other-session");
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
      expect(sent().filter((e) => e.type === "goal.update")).toHaveLength(count);
    } finally {
      await hook.unmount();
    }
  });

  test("clear failure is visible, and late clear success cannot erase a replacement", async () => {
    const { hook, ws, sent, progress } = await goalFixture();
    try {
      await act(async () => {
        const read = sent().findLast((e) => e.type === "goal.get");
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: read.requestId,
          ok: true,
          goal: { objective: "finish", goalId: "original", revision: 7, paused: true },
        });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.app.clearGoal("goal-session");
        await flushMicrotasks();
        const request = sent().findLast((e) => e.type === "goal.clear");
        ws.message({
          type: "goal.cleared",
          sessionId: "goal-session",
          requestId: request.requestId,
          ok: false,
          message: "worker did not respond",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.notice).toBe("worker did not respond");
      const refresh = sent().findLast((e) => e.type === "goal.get");
      expect(sent().filter((e) => e.type === "goal.get")).toHaveLength(2);
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: refresh.requestId,
          ok: true,
          goal: { objective: "updated elsewhere", goalId: "original", revision: 8, paused: true },
        });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.app.clearGoal("goal-session");
        await flushMicrotasks();
      });
      const request = sent().findLast((e) => e.type === "goal.clear");
      expect(request).toMatchObject({ expectedGoalId: "original", expectedRevision: 8 });
      // A replacement Goal lands durably while the clear is in flight; the
      // advanced watermark re-reads the Goal.
      await progress(1, "idle");
      const replaced = sent().findLast((e) => e.type === "goal.get");
      expect(sent().filter((e) => e.type === "goal.get")).toHaveLength(3);
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: replaced.requestId,
          ok: true,
          goal: { objective: "replacement", goalId: "replacement", revision: 1, paused: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.chat.goalId).toBe("replacement");
      await act(async () => {
        ws.message({
          type: "goal.cleared",
          sessionId: "goal-session",
          requestId: request.requestId,
          ok: true,
          cleared: true,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.chat.goalId).toBe("replacement");
    } finally {
      await hook.unmount();
    }
  });

  test("a durable write fences an older snapshot and reconnect reloads durable Goal state", async () => {
    const { hook, ws, sent, progress, auth } = await goalFixture();
    try {
      const first = sent().findLast((e) => e.type === "goal.get");
      // The Session advances before the first read answers; a newer read replaces it.
      await progress(1, "idle");
      const second = sent().findLast((e) => e.type === "goal.get");
      expect(second.requestId).not.toBe(first.requestId);
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: first.requestId,
          ok: true,
          goal: { objective: "old", goalId: "old", revision: 7, paused: true },
        });
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: second.requestId,
          ok: true,
          goal: { objective: "replacement", goalId: "replacement", revision: 1, paused: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.chat.goalId).toBe("replacement");
      await act(async () => {
        ws.message(auth);
        await flushMicrotasks();
      });
      const third = sent().findLast((e) => e.type === "goal.get");
      expect(third.requestId).not.toBe(second.requestId);
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: third.requestId,
          ok: true,
          goal: { objective: "replacement", goalId: "replacement", revision: 2, paused: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.chat).toMatchObject({
        goalId: "replacement",
        goalRevision: 2,
        goalPaused: true,
      });
    } finally {
      await hook.unmount();
    }
  });

  test("a background Goal read with no visible Goal never reports a chat send failure", async () => {
    const { hook, ws, sent } = await goalFixture();
    try {
      const read = sent().findLast((e) => e.type === "goal.get");
      const before = hook.result.current.app.notice;
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: read.requestId,
          ok: false,
          message: "Native Session command requires the current native Session",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.notice).toBe(before);
      await act(async () => {
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
      expect(sent().filter((e) => e.type.startsWith("goal.")).map((e) => e.type)).toEqual([
        "goal.get",
        "goal.get",
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("an unsupported external snapshot is silent and dispatches no native control", async () => {
    const { hook, ws, sent } = await goalFixture();
    try {
      const request = sent().findLast((event) => event.type === "goal.get");
      const priorNotice = hook.result.current.app.notice;
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: request.requestId,
          ok: false,
          unsupported: true,
          message: "external runtime owns this session",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.notice).toBe(priorNotice);
      await act(async () => {
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
      expect(hook.result.current.app.notice).toContain("external runtime owns this session");
      expect(sent().filter((event) => event.type === "goal.get")).toHaveLength(2);
      expect(hook.result.current.app.goalControlBusy).toBe(false);
      expect(
        sent().filter((event) => ["goal.update", "goal.clear", "goal.extend"].includes(event.type)),
      ).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("an unanswered extension is asked for again under the same operation", async () => {
    const { hook, ws, sent, progress } = await goalFixture(true);
    const operations = () =>
      sent().flatMap((e) => (e.type === "goal.extend" ? [e.operationId] : []));
    const extend = () =>
      act(async () => {
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
    const answer = (ok: boolean) =>
      act(async () => {
        const { requestId } = sent().findLast((e) => e.type === "goal.extend")!;
        ws.message({ type: "goal.extended", sessionId: "goal-session", requestId, ok });
        await flushMicrotasks();
      });
    const snapshot = () =>
      act(async () => {
        const read = sent().findLast((e) => e.type === "goal.get")!;
        ws.message({
          type: "goal.state", sessionId: "goal-session", requestId: read.requestId, ok: true,
          goal: { objective: "goal", goalId: "goal", revision: 1, paused: false },
        });
        await flushMicrotasks();
      });
    try {
      await progress(1, "running");
      await snapshot();
      await extend();
      // The Host answers a control it lost track of with a failure.
      await answer(false);
      await snapshot();
      await extend();
      await answer(true);
      await extend();
      const [first, again, next] = operations();
      expect(first).toBeString();
      expect(again).toBe(first);
      expect(next).not.toBe(first);
    } finally {
      await hook.unmount();
    }
  });

  test("old peer rejects idle resume clearly but keeps running extension and clear acknowledgments usable", async () => {
    const { hook, ws, sent, progress } = await goalFixture(false);
    try {
      await act(async () => {
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
      expect(hook.result.current.app.notice).toContain("不支持恢复目标");
      expect(sent().some((e) => e.type === "goal.update")).toBe(false);
      // The Session's own status says it runs; extension needs no Goal revision.
      await progress(1, "running");
      await act(async () => {
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
      expect(sent().findLast((e) => e.type === "goal.extend")).toMatchObject({ addTurns: 100 });
      await act(async () => {
        ws.message({ type: "goal.extended", sessionId: "goal-session", ok: true });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.goalControlBusy).toBe(false);
      await act(async () => {
        hook.result.current.app.clearGoal("goal-session");
        await flushMicrotasks();
        ws.message({ type: "goal.extended", sessionId: "goal-session", ok: true });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.goalControlBusy).toBe(true);
      await act(async () => {
        ws.message({ type: "goal.cleared", sessionId: "goal-session", ok: true, cleared: true });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.goalControlBusy).toBe(false);
    } finally {
      await hook.unmount();
    }
  });
});

for (const transition of ["loading", "blocked", "reconnect", "selection"] as const)
  test(`pending Goal failure remains useful across ${transition}`, async () => {
    setupBrowser();
    const sent: any[] = [],
      notices: string[] = [];
    const options = {
      sessionId: "first",
      epoch: 1,
      loading: false,
      blocked: false,
      selection: () => ({ sessionId: options.sessionId, epoch: options.epoch }),
      chat: { goalId: "goal", goalRevision: 7, goalPaused: true, run: "idle" } as any,
      running: false,
      send: (event: any) => {
        sent.push(event);
        return true;
      },
      publish() {},
      notice: (message: string) => notices.push(message),
    };
    const hook = await renderHook(() => useRemoteGoalControls(options));
    try {
      await act(async () => {
        hook.result.current.handle({ type: "auth.ok", capabilities: { goalControls: 1 } } as any);
      });
      await act(async () => {
        hook.result.current.handle({
          type: "goal.state",
          sessionId: "first",
          requestId: sent.at(-1).requestId,
          ok: true,
          goal: null,
        });
      });
      await act(async () => {
        hook.result.current.continueGoal("first");
      });
      const action = sent.findLast((e) => e.type === "goal.update");
      if (transition === "loading") {
        options.loading = true;
        await hook.rerender();
      }
      if (transition === "blocked") {
        options.blocked = true;
        await hook.rerender();
      }
      if (transition === "selection") {
        options.sessionId = "second";
        options.epoch++;
        await hook.rerender();
      }
      if (transition === "reconnect")
        await act(async () => {
          hook.result.current.handle({ type: "auth.ok", capabilities: { goalControls: 1 } } as any);
        });
      await act(async () => {
        hook.result.current.handle({
          type: "goal.updated",
          sessionId: "first",
          requestId: action.requestId,
          ok: false,
          message: "Goal changed; refresh and retry",
        });
      });
      expect(notices.length).toBe(transition === "selection" ? 0 : 1);
      if (transition === "loading") expect(notices[0]).toContain("Goal changed");
      if (transition === "reconnect") expect(notices[0]).toContain("未确认");
      expect(sent.filter((e) => e.type === "goal.update")).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });

for (const failure of ["send", "lost", "reply"] as const)
  test(`Goal snapshot ${failure} failure can recover with a read before any mutation`, async () => {
    setupBrowser();
    const sent: any[] = [];
    const options = {
      sessionId: "first",
      epoch: 1,
      loading: false,
      blocked: false,
      selection: () => ({ sessionId: "first", epoch: 1 }),
      chat: { goalId: "goal", goalRevision: 7, goalPaused: true, run: "idle" } as any,
      running: false,
      send: (event: any) => {
        sent.push(event);
        return !(failure === "send" && sent.length === 1);
      },
      publish: (event: any) => {
        options.chat.goalRevision = event.revision;
      },
      notice() {},
    };
    const hook = await renderHook(() => useRemoteGoalControls(options));
    try {
      await act(async () => {
        hook.result.current.handle({ type: "auth.ok", capabilities: { goalControls: 1 } } as any);
      });
      if (failure === "reply")
        await act(async () => {
          hook.result.current.handle({
            type: "goal.state",
            sessionId: "first",
            requestId: sent.at(-1).requestId,
            ok: false,
            message: "temporarily unavailable",
          });
        });
      await act(async () => {
        hook.result.current.continueGoal("first");
      });
      expect(sent.map((event) => event.type)).toEqual(["goal.get", "goal.get"]);
      await act(async () => {
        hook.result.current.handle({
          type: "goal.state",
          sessionId: "first",
          requestId: sent.at(-1).requestId,
          ok: true,
          goal: { goalId: "goal", revision: 8, objective: "latest", paused: true },
        });
      });
      await hook.rerender();
      await act(async () => {
        hook.result.current.continueGoal("first");
      });
      expect(sent.at(-1)).toMatchObject({ type: "goal.update", expectedRevision: 8 });
      expect(sent.filter((event) => event.type === "goal.update")).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });

test("a phone-created CLI room is matched by its requestId, then chats and answers AskUserQuestion", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  const ws = FakeWebSocket.instances[0]!;
  const sent = () => ws.sent.map((payload) => JSON.parse(payload));
  try {
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    // An older Host cannot echo the requestId: refuse instead of guessing.
    expect(hook.result.current.ccRoomCreateSupported).toBe(false);
    await act(async () => {
      hook.result.current.createCcRoom?.("/repo", "codex", "acceptEdits");
      await flushMicrotasks();
    });
    expect(sent().some((event) => event.type === "room.create")).toBe(false);
    expect(hook.result.current.notice).toContain("更新电脑端");

    await act(async () => {
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        capabilities: { roomCreate: 1 },
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.createCcRoom?.("/repo", "codex", "acceptEdits");
      await flushMicrotasks();
    });
    const create = sent().find((event) => event.type === "room.create");
    expect(create).toMatchObject({ cwd: "/repo", kind: "codex", permissionMode: "acceptEdits" });
    expect(typeof create.requestId).toBe("string");
    expect(hook.result.current.ccRoomCreating).toEqual({
      cwd: "/repo",
      kind: "codex",
      permissionMode: "acceptEdits",
    });

    // Another phone's create is broadcast too; it must not pull this tab in.
    await act(async () => {
      ws.message({ type: "room.opened", roomId: "theirs", status: "running", requestId: "other" });
      ws.message({ type: "room.opened", roomId: "theirs-legacy", status: "running" });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeRoomId).toBeUndefined();
    expect(hook.result.current.ccRoomCreating).toBeDefined();

    await act(async () => {
      ws.message({
        type: "room.list.ok",
        rooms: [
          {
            id: "mine",
            name: "repo",
            cwd: "/repo",
            kind: "codex",
            permissionMode: "acceptEdits",
            createdAt: 1,
            lastActiveAt: 1,
            open: true,
            observing: false,
          },
        ],
      });
      ws.message({
        type: "room.opened",
        roomId: "mine",
        status: "running",
        requestId: create.requestId,
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeRoomId).toBe("mine");
    expect(hook.result.current.ccRoomCreating).toBeUndefined();

    expect(hook.result.current.workSessionRead.selection?.sessionId).toBe("room-mine");
    // Input goes straight to the new room before any CLI session id exists.
    await act(async () => {
      void hook.result.current.sendChat({ text: "hello", attachments: [] });
      await flushMicrotasks();
    });
    expect(sent()).toContainEqual(
      expect.objectContaining({ type: "room.send", roomId: "mine", text: "hello" }),
    );

    await act(async () => {
      ws.message({
        type: "ccRoom.approvalRequest",
        roomId: "mine",
        req: {
          requestId: "ask-1",
          toolName: "AskUserQuestion",
          input: {},
          askUser: { question: "Which?", options: ["A", "B"], multiSelect: false },
        },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.approvals).toMatchObject([
      { roomId: "mine", requestId: "ask-1", description: "Which?", options: ["A", "B"] },
    ]);
    await act(async () => {
      hook.result.current.respondCcApproval("mine", "ask-1", { behavior: "allow", answer: "B" });
      await flushMicrotasks();
    });
    expect(sent()).toContainEqual(
      expect.objectContaining({
        type: "ccRoom.respondApproval",
        roomId: "mine",
        requestId: "ask-1",
        decision: { behavior: "allow", answer: "B" },
      }),
    );

    // A refused create reports the Host's reason on this tab's requestId.
    await act(async () => {
      hook.result.current.createCcRoom?.("/repo", "claude-code", "bypassPermissions");
      await flushMicrotasks();
    });
    const refused = sent()
      .filter((event) => event.type === "room.create")
      .at(-1);
    await act(async () => {
      ws.message({ type: "room.error", requestId: refused.requestId, message: "不在可信目录" });
      await flushMicrotasks();
    });
    expect(hook.result.current.ccRoomCreating).toBeUndefined();
    expect(hook.result.current.notice).toBe("不在可信目录");
    expect(hook.result.current.activeRoomId).toBe("mine");
  } finally {
    await hook.unmount();
  }
});

describe("useRemoteApp host-internal requests and approval badges", () => {
  test("host-internal worker requests never become approval cards", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const line = (requestId: string, toolName: string, extra: Record<string, unknown>) => ({
      method: "agent/approvalRequest",
      params: {
        sessionId: "s1",
        requestId,
        ...extra,
        request: { toolName, args: { action: "navigate" }, riskLevel: "low" },
      },
    });
    const routed = { connectionId: "worker", generation: 1 };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        // Older hosts relay a sub-agent's one-way notice and host loopbacks too.
        ws.message(
          line("child", "__browser_action__", {
            childHost: { sourceSessionId: "child", bindingId: "b", activate: true },
          }),
        );
        for (const toolName of [
          "__browser_action__",
          "__panel_action__",
          "__credential_action__",
          "__workspace_action__",
        ])
          ws.message(line(toolName, toolName, routed));
        ws.message(line("bash", "Bash", routed));
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((approval) => approval.requestId)).toEqual(["bash"]);
    } finally {
      await hook.unmount();
    }
  });
});

function capturedTimers(delays: number[]) {
  const originalSet = globalThis.setTimeout;
  const fired = new Map<number, Array<() => void>>();
  const restore = defineTestProperty(globalThis, "setTimeout", {
    value: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay !== undefined && delays.includes(delay)) {
        const list = fired.get(delay) ?? [];
        list.push(() => callback(...args));
        fired.set(delay, list);
      }
      return originalSet(callback, delay, ...args);
    },
  });
  return { last: (delay: number) => fired.get(delay)?.at(-1), restore };
}

describe("useRemoteApp new-session failures the phone used to swallow", () => {
  test("local notices use the Web language at timeout and relabel without retrying creation", async () => {
    setupBrowser();
    const timers = capturedTimers([30_000]);
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
        hook.result.current.newSession({ projectId: null });
      });
      const frames = [...ws.sent];
      const expire = timers.last(30_000)!;
      await act(async () => saveUILanguage("en"));
      await act(async () => expire());
      expect(hook.result.current.notice).toBe("Session creation timed out. Try again.");
      await act(async () => saveUILanguage("zh"));
      expect(hook.result.current.notice).toBe("创建会话超时，请重试。");
      expect(hook.result.current.sessionCreationFailures).toBe(1);
      expect(ws.sent).toEqual(frames);
      expect(FakeWebSocket.instances).toEqual([ws]);
    } finally {
      await hook.unmount();
      timers.restore();
    }
  });

  test("a dropped connection during creation says the session was not created", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      await act(async () => {
        ws.close();
        await flushMicrotasks();
      });
      expect(hook.result.current.sessionCreationFailures).toBe(1);
      expect(hook.result.current.notice).toBe("连接中断，新建会话未完成，请重试。");
    } finally {
      await hook.unmount();
    }
  });

  // A v3 creation's confirmation carries the Host-issued scope of the socket
  // that asked; a renewed socket cannot vouch for it, so it is not asked again.
  test("a creation whose socket was renewed while online fails visibly and a late reply cannot bind", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const host = new V3Host(ws);
    host.projects.push({ projectId: unassignedSessionProject, name: "Unassigned" });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const auth = { type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId };
    const creates = () =>
      ws.sent.map((line) => JSON.parse(line)).filter((event) => event.type === "session.create");
    try {
      await act(async () => {
        ws.open();
        ws.message(auth);
        await host.drain(settle);
      });
      await act(async () => {
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      expect(creates()).toHaveLength(1);
      // A renewed relay socket authenticates without leaving online.
      await act(async () => {
        ws.message(auth);
        await host.drain(settle);
      });
      expect(creates()).toHaveLength(1);
      expect(hook.result.current.sessionCreationFailures).toBe(1);
      expect(hook.result.current.notice).toBe("连接中断，新建会话未完成，请重试。");
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientRequestId: creates()[0].clientRequestId,
          sessionId: "created-after-renewal",
          projectId: null,
          cwd: null,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("an unanswered CLI open stops blocking, and a new session overrides a pending one", async () => {
    setupBrowser();
    const timers = capturedTimers([15_000]);
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
        hook.result.current.openCcSession("cli", "/repo", "default");
        await flushMicrotasks();
      });
      expect(hook.result.current.ccModeRequest).toEqual({ mode: "default", switching: false });
      await act(async () => {
        timers.last(15_000)!();
        await flushMicrotasks();
      });
      expect(hook.result.current.ccModeRequest).toBeUndefined();
      expect(hook.result.current.notice).toContain("电脑没有回应");

      await act(async () => {
        hook.result.current.openCcSession("cli", "/repo", "default");
        await flushMicrotasks();
      });
      // A Host mode card the user still has to decide keeps the request open.
      await act(async () => {
        const open = ws.sent
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "ccRoom.openSession")
          .at(-1);
        ws.message({
          type: "ccRoom.approvalRequest",
          roomId: "room-1",
          req: {
            requestId: "mode-1",
            toolName: "permission",
            input: {},
            purpose: "room-permission-mode",
            modeChange: { cwd: "/repo", toMode: "default", openRequestId: open.requestId },
          },
        });
        await flushMicrotasks();
        timers.last(15_000)!();
        await flushMicrotasks();
      });
      expect(hook.result.current.ccModeRequest).toBeDefined();
      await act(async () => {
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      expect(hook.result.current.ccModeRequest).toBeUndefined();
    } finally {
      await hook.unmount();
      timers.restore();
    }
  });

  test("a CLI room created while the socket was replaced is found in the room list", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    const room = (id: string, createdAt: number) => ({
      id,
      name: "repo",
      cwd: "/repo",
      kind: "codex",
      permissionMode: "default",
      createdAt,
      lastActiveAt: createdAt,
      open: true,
      observing: false,
    });
    const auth = { type: "auth.ok", capabilities: { roomCreate: 1 } };
    try {
      await act(async () => {
        ws.open();
        ws.message(auth);
        ws.message({ type: "room.list.ok", rooms: [room("older", Date.now())] });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.createCcRoom?.("/repo", "codex");
        await flushMicrotasks();
      });
      expect(hook.result.current.ccRoomCreating).toBeDefined();
      const lists = () => sent().filter((event) => event.type === "room.list").length;
      const before = lists();
      await act(async () => {
        ws.message(auth);
        await flushMicrotasks();
      });
      // Still waiting, and asking the Host what exists now.
      expect(hook.result.current.ccRoomCreating).toBeDefined();
      expect(lists()).toBeGreaterThan(before);
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [room("older", Date.now())] });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoomId).toBeUndefined();
      await act(async () => {
        ws.message({
          type: "room.list.ok",
          rooms: [room("older", Date.now()), room("mine", Date.now())],
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.ccRoomCreating).toBeUndefined();
      expect(hook.result.current.activeRoomId).toBe("mine");
      expect(hook.result.current.activeRoom?.id).toBe("mine");
    } finally {
      await hook.unmount();
    }
  });
});

test("a persisted work revision after input acceptance reads the durable Goal without replaying the input", async () => {
  setupBrowser();
  const sent: any[] = [];
  const options = {
    sessionId: "work",
    epoch: 2,
    loading: false,
    blocked: false,
    outputRevision: 12,
    selection: () => ({ sessionId: "work", epoch: 2 }),
    chat: { run: "idle" } as any,
    running: false,
    send: (e: unknown) => {
      sent.push(e);
      return true;
    },
    publish() {},
    notice() {},
  };
  const hook = await renderHook(() => useRemoteGoalControls(options));
  try {
    await act(async () => {
      hook.result.current.handle({ type: "auth.ok", capabilities: { goalControls: 1 } } as any);
    });
    await act(async () => {
      hook.result.current.handle({
        type: "goal.state",
        sessionId: "work",
        requestId: sent.at(-1).requestId,
        ok: true,
        goal: null,
      });
    });
    options.outputRevision++;
    await hook.rerender();
    await hook.rerender();
    expect(sent.map((event) => event.type)).toEqual(["goal.get", "goal.get"]);
  } finally {
    await hook.unmount();
  }
});

test("a CLI room from the work list opens its original room for sending", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  const ws = FakeWebSocket.instances[0]!;
  const host = new V3Host(ws);
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const row = v3Row("room-mine", { runtime: "codex", root: "/repo" });
  host.rows = [{ ...row, source: { ...row.source, origin: "cli-room" } }];
  try {
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device", name: "Phone" },
        sessionReadHostId: v3HostId,
      });
      ws.message({
        type: "room.list.ok",
        rooms: [
          {
            id: "mine",
            name: "original",
            sessionId: "thread",
            cwd: "/repo",
            kind: "codex",
            open: true,
          },
        ],
      });
      await host.drain(settle);
    });
    const [entry] = hook.result.current.sessions;
    expect(entry?.id).toBe("room-mine");
    await act(async () => {
      hook.result.current.selectSession(entry!.id);
      await host.drain(settle);
    });
    expect(hook.result.current.activeRoomId).toBe("mine");
    expect(hook.result.current.workSessionRead.selection?.sessionId).toBe("room-mine");
    await act(async () => {
      const pending = hook.result.current.sendChat({ text: "a follow-up", attachments: [] });
      await host.drain(settle);
      const send = ws.sent.map((line) => JSON.parse(line)).findLast((e) => e.type === "room.send");
      expect(send).toMatchObject({ roomId: "mine", text: "a follow-up" });
      ws.message({ type: "room.accepted", roomId: "mine", clientMessageId: send.clientMessageId });
      expect(await pending).toBe(true);
    });
  } finally {
    await hook.unmount();
  }
});

test("paired stop waits for a turn and an old receipt never cancels a replacement", async () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  const ws = FakeWebSocket.instances[0]!;
  const host = new V3Host(ws, true);
  host.rows = [v3Row("work")];
  const stops = () => ws.sent.map(line => JSON.parse(line)).filter(e => e.type === "run.stop");
  let active = false;
  host.answers["session-v2/sessions/open"] = () => ({
    result: {
      ...v3Opened(host.rows[0]!).result,
      turns: active ? [{
        turnId: "desktop-turn", ordinal: 1, updatedOrdinal: 1, status: "inProgress",
        stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
        itemsView: "summary", items: [],
      }] : [],
      watermark: 1,
    },
  });
  try {
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId, capabilities: {} });
      await host.drain(settle);
      hook.result.current.selectSession("work");
      await host.drain(settle);
    });
    await act(async () => {
      active = true;
      hook.result.current.stopRun();
      await host.drain(settle);
    });
    expect(stops()).toEqual([]);
    await act(async () => {
      hook.result.current.stopRun();
      hook.result.current.stopRun();
      await host.drain(settle);
    });
    expect(stops()).toHaveLength(1);
    expect(stops()[0]).toMatchObject({ sessionId: "work", expectedRunId: "desktop-turn" });
    await act(async () => {
      ws.message({ ...stops()[0], type: "run.stopResult", expectedRunId: "old", status: "stale" });
      hook.result.current.stopRun();
      await host.drain(settle);
    });
    expect(stops()).toHaveLength(1);
  } finally {
    await hook.unmount();
  }
});

test("paired web and phone guide only the displayed work turn and the observed queue version", async () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  const ws = FakeWebSocket.instances[0]!;
  const host = new V3Host(ws, true);
  host.rows = [v3Row("work")];
  const method = "session-v2/sessions/queue";
  const items: Record<string, unknown>[] = [];
  let version = 1;
  host.answers["session-v2/sessions/open"] = () => ({
    result: {
      ...v3Opened(host.rows[0]!).result,
      turns: [{
        turnId: "desktop-turn", ordinal: 1, updatedOrdinal: 1, status: "inProgress",
        stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
        itemsView: "summary", items: [],
      }],
      watermark: 1,
    },
  });
  host.answers[method] = ({ action }) => {
    if (action.kind === "claim") return v3Error(-32012, "busy");
    if (action.kind !== "read") version++;
    if (action.kind === "enqueue")
      items.push({ ...action.item, createdAt: version, mine: true, status: "queued" });
    return { result: {
      sessionId: "work", hostId: v3HostId, generation: "work-v1", version, paused: false,
      items: items.map(i => ({ ...i })),
    } };
  };
  try {
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: v3HostId, capabilities: {} });
      await host.drain(settle);
      hook.result.current.selectSession("work");
      await host.drain(settle);
    });
    await act(async () => { await host.drain(settle); });
    expect(hook.result.current.guideRunId).toBe("desktop-turn");
    await act(async () => {
      const sent = hook.result.current.sendChat({
        text: "focus", attachments: [], guideRunId: hook.result.current.guideRunId,
      });
      await host.drain(settle);
      expect(await sent).toBe(true);
    });
    expect(hook.result.current.guideQueued).toBeFunction();
    await act(async () => {
      hook.result.current.guideQueued!();
      await host.drain(settle);
    });
    expect(host.reads(method).map(r => r.params.action)
      .filter(a => a.kind === "enqueue" || a.kind === "guide")).toMatchObject([
        { kind: "enqueue", expected: 1, guideRunId: "desktop-turn", item: { text: "focus" } },
        { kind: "guide", expected: 2, expectedRunId: "desktop-turn" },
      ]);
    expect(host.reads("session-v2/sessions/submitInput")).toHaveLength(0);
  } finally {
    await hook.unmount();
  }
});
