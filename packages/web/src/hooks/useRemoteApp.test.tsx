import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mobilePrepareInputAttachments,
  sessionReadMethods,
  sessionVersion,
  unassignedSessionProject,
} from "@cjhyy/code-shell-core/session-v2";
import { act } from "react";
import { MobileMessageDraft } from "../../../../apps/mobile/src/message-draft";
import { saveUILanguage, setRuntimeUILanguage } from "../lib/uiLanguage";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteApp } from "./useRemoteApp";
import { useRemoteGoalControls } from "./useRemoteGoalControls";
import { useDesktopController } from "../../app/DesktopApp.js";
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

test("the phone lists CodeShell sessions across providers and ignores standalone CLI rooms", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp({ externalCliSessions: false }));
  const ws = FakeWebSocket.instances[0]!;
  const sent = () => ws.sent.map((line) => JSON.parse(line));
  const rows = ["claude-code", "codex"].map((provider) => ({
    id: `owned-${provider}`,
    cwd: "/repo",
    title: provider,
    updatedAt: 1,
    origin: "desktop",
    provider,
  }));
  try {
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "Project" }] });
      await flushMicrotasks();
      hook.result.current.selectProject("/repo");
      await flushMicrotasks();
    });
    const list = sent().findLast((event) => event.type === "session.list");
    await act(async () => {
      ws.message({ type: "session.list.ok", requestId: list.requestId, sessions: rows });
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
      await flushMicrotasks();
      hook.result.current.loadAllCcSessions?.();
      hook.result.current.openCcSession("standalone", "/repo", "default", "codex");
      for (const row of rows) expect(hook.result.current.selectSession(row.id)).toBe(true);
      await flushMicrotasks();
    });
    expect(hook.result.current.sessions).toEqual(rows);
    expect(hook.result.current.ccSessions).toEqual([]);
    expect(hook.result.current.roomAttention).toEqual([]);
    expect(hook.result.current.notice).not.toBe("CLI failed");
    expect(hook.result.current.projects[0]?.name).toBe("Project");
    expect(
      sent()
        .filter((e) => e.type === "session.select")
        .map((e) => e.sessionId),
    ).toEqual(rows.map((row) => row.id));
    const cliRequests = sent().filter(
      (e) => e.type === "room.list" || e.type.startsWith("ccRoom."),
    );
    expect(cliRequests).toEqual([]);
  } finally {
    await hook.unmount();
  }
});

test("all-project navigation keeps loaded pages while another project's history loads", async () => {
  setupBrowser();
  const hook = await renderHook(() => {
    const app = useRemoteApp({ sessionCatalog: "all" });
    return { app, controller: useDesktopController(app, undefined, () => {}) };
  });
  const ws = FakeWebSocket.instances[0]!;
  const requests = () =>
    ws.sent.map((line) => JSON.parse(line)).filter((event) => event.type === "session.list");
  const latest = () => requests().at(-1)!;
  const row = (id: string, cwd: string | null) => ({ id, cwd, title: id, updatedAt: 1 });
  try {
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      ws.message({
        type: "room.projects.ok",
        projects: [
          { id: "a", path: "/a", name: "A" },
          { id: "b", path: "/b", name: "B" },
        ],
      });
      await flushMicrotasks();
    });
    expect(latest().cwds).toBeUndefined();
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        requestId: latest().requestId,
        sessions: [row("a1", "/a"), row("unbound", null)],
        nextCursor: "page-2",
      });
      await flushMicrotasks();
    });
    const firstPageRequests = requests().length;
    expect(firstPageRequests).toBe(1);
    await act(async () => {
      hook.result.current.app.loadMoreSessions!();
      await flushMicrotasks();
    });
    expect(latest().cursor).toBe("page-2");
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        requestId: latest().requestId,
        sessions: [row("b1", "/b")],
        nextCursor: "page-3",
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.controller.selectSession("b1");
      await flushMicrotasks();
    });
    expect(requests()).toHaveLength(firstPageRequests + 1);
    expect(hook.result.current.app.loading.sessionHistory).toBe(true);
    expect(hook.result.current.controller.navigationSessionsLoading).toBe(false);
    expect(hook.result.current.controller.navigationSessions.map((item) => item.sessionId)).toEqual(
      ["a1", "unbound", "b1"],
    );
    expect(hook.result.current.controller.sessions.map((item) => item.sessionId)).toEqual(["b1"]);
    expect(getApiWorkspace()).toBe("/b");
    await act(async () => {
      hook.result.current.controller.selectSession("unbound");
      await flushMicrotasks();
    });
    expect(hook.result.current.controller.workspaceCwd).toBeNull();
    expect(hook.result.current.app.activeProjectCwd).toBeNull();
    expect(hook.result.current.app.activeProjectId).toBeNull();
    expect(getApiWorkspace()).toBeUndefined();
    expect(hook.result.current.controller.sessions.map((item) => item.sessionId)).toEqual([
      "unbound",
    ]);
    await expect(hook.result.current.controller.selectPanelSession!("b1")).rejects.toThrow(
      "此对话不在当前项目中",
    );
    expect(hook.result.current.controller.navigationSessions).toHaveLength(3);
    await act(async () => {
      // Visibility/focus refresh must keep the already loaded second page.
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    expect(hook.result.current.controller.navigationSessionsLoading).toBe(true);
    expect(hook.result.current.controller.navigationSessions).toHaveLength(3);
    expect(latest().cursor).toBeUndefined();
    expect(latest().cwds).toBeUndefined();
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        requestId: latest().requestId,
        sessions: [{ ...row("a1", "/a"), title: "Updated A" }],
        nextCursor: "refreshed-page-2",
      });
      ws.message({ type: "session.history.ok", sessionId: "b1", events: [] });
      await flushMicrotasks();
    });
    expect(hook.result.current.app.loading.sessionHistory).toBe(true);
    expect(hook.result.current.controller.navigationSessionsLoading).toBe(false);
    expect(hook.result.current.controller.navigationSessions.map((item) => item.sessionId)).toEqual(
      ["a1", "unbound", "b1"],
    );
    expect(hook.result.current.controller.navigationSessions[0]?.title).toBe("Updated A");
    await act(async () => {
      hook.result.current.app.refreshSessions(["/b"]);
      await flushMicrotasks();
    });
    expect(latest().cwds).toBeUndefined();
    await act(async () => {
      // A complete catalog can authoritatively remove an archived/deleted row.
      ws.message({
        type: "session.list.ok",
        requestId: latest().requestId,
        sessions: [row("unbound", null)],
        nextCursor: null,
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.controller.navigationSessions.map((item) => item.sessionId)).toEqual(
      ["unbound"],
    );
  } finally {
    await hook.unmount();
  }
});

for (const { label, cwd } of [
  { label: "a secondary project root", cwd: "/secondary" },
  { label: "an explicit no-project target", cwd: null },
]) {
  test(`all-project refresh preserves ${label} for an older selected conversation`, async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("catalog refresh send tests make no HTTP requests");
      },
      writable: true,
    });
    const hook = await renderHook(() => {
      const app = useRemoteApp({ sessionCatalog: "all" });
      return { app, controller: useDesktopController(app, undefined, () => {}) };
    });
    const ws = FakeWebSocket.instances[0]!;
    const latest = (type: string) =>
      ws.sent
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === type)
        .at(-1)!;
    const recent = { id: "recent", cwd: "/primary", title: "Recent", updatedAt: 2 };
    const selected = { id: "older", cwd, title: "Older", updatedAt: 1 };
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({
          type: "room.projects.ok",
          projects: [
            {
              id: "project",
              name: "Project",
              path: "/primary",
              roots: [{ path: "/primary" }, { path: "/secondary" }],
            },
          ],
        });
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: latest("session.list").requestId,
          sessions: [recent],
          nextCursor: "page-2",
        });
        await flushMicrotasks();
        hook.result.current.app.loadMoreSessions!();
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: latest("session.list").requestId,
          sessions: [selected],
          nextCursor: null,
        });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.controller.selectSession(selected.id);
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({ type: "session.history.ok", sessionId: selected.id, events: [] });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.activeCwd).toBe(cwd);
      expect(hook.result.current.app.activeProjectCwd).toBe(cwd === null ? null : "/primary");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(latest("session.list").cursor).toBeUndefined();
      expect(latest("session.list").cwds).toBeUndefined();
      await act(async () => {
        // The Host names the selected conversation even when it is not on this page.
        ws.message({
          type: "session.list.ok",
          requestId: latest("session.list").requestId,
          sessions: [recent],
          activeSessionId: selected.id,
          nextCursor: "refreshed-page-2",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.activeCwd).toBe(cwd);
      expect(hook.result.current.controller.workspaceCwd).toBe(cwd);
      expect(getApiWorkspace()).toBe(cwd ?? undefined);
      expect(
        hook.result.current.controller.navigationSessions.map((item) => item.sessionId),
      ).toEqual([recent.id, selected.id]);
      await act(async () => {
        hook.result.current.controller.setDraft("Continue the older conversation");
        await flushMicrotasks();
      });
      await act(async () => {
        expect(hook.result.current.controller.send()).toBe(true);
        await flushMicrotasks();
      });
      const sent = latest("chat.send");
      expect(sent.sessionId).toBe(selected.id);
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          sessionId: selected.id,
          clientMessageId: sent.clientMessageId,
          cwd,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.controller.error).toBe("");
      await act(async () => {
        hook.result.current.app.refreshSessions();
        await flushMicrotasks();
        // A complete catalog still retires metadata for a missing conversation.
        ws.message({
          type: "session.list.ok",
          requestId: latest("session.list").requestId,
          sessions: [recent],
          activeSessionId: selected.id,
          nextCursor: null,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.activeCwd).toBeUndefined();
      expect(
        hook.result.current.controller.navigationSessions.map((item) => item.sessionId),
      ).toEqual([recent.id]);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });
}

test("all-project catalog retention is retired when the paired identity changes or is revoked", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp({ sessionCatalog: "all" }));
  const ws = FakeWebSocket.instances[0]!;
  const latest = () =>
    ws.sent
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "session.list" && event.requestId)
      .at(-1)!;
  try {
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "First" } });
      await flushMicrotasks();
      hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
    const oldRequest = latest();
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        requestId: oldRequest.requestId,
        sessions: [{ id: "old", cwd: "/old", title: "old", updatedAt: 1 }],
        nextCursor: "more-old",
      });
      await flushMicrotasks();
      ws.message({ type: "auth.ok", device: { id: "device-2", name: "Second" } });
      await flushMicrotasks();
    });
    expect(hook.result.current.sessions).toEqual([]);
    expect(hook.result.current.sessionsHasMore).toBe(false);
    await act(async () => {
      hook.result.current.refreshSessions();
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        requestId: oldRequest.requestId,
        sessions: [{ id: "late-old", cwd: "/old", title: "old", updatedAt: 1 }],
        nextCursor: "more-old",
      });
      ws.message({
        type: "session.list.ok",
        requestId: latest().requestId,
        sessions: [{ id: "new", cwd: "/new", title: "new", updatedAt: 2 }],
        nextCursor: "more-new",
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.sessions.map((item) => item.id)).toEqual(["new"]);
    await act(async () => {
      ws.message({ type: "auth.failed", message: "revoked" });
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("unpaired");
    expect(hook.result.current.sessions).toEqual([]);
    expect(hook.result.current.sessionsHasMore).toBe(false);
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

  test("work history failure stays with the conversation while browsing Mimi activity and retrying", async () => {
    setupBrowser();
    let mimi = false;
    const hook = await renderHook(() =>
      useRemoteApp({
        sessionCatalog: "all",
        externalCliSessions: mimi,
        externalRoomApprovals: mimi,
      }),
    );
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    const failRead = async () => {
      const selection = sent().findLast((event) => event.type === "session.select");
      ws.message({ ...selection, type: "session.recovery.ready", ok: true, journalRequired: true });
      await flushMicrotasks();
      const read = sent().findLast((event) => event.type === "session.historyView");
      ws.message({ ...read, result: { status: "incomplete" } });
      await flushMicrotasks();
    };
    try {
      await act(async () => {
        ws.open();
        ws.message({
          type: "auth.ok",
          capabilities: { outputJournal: 1, historyView: 1, turnQueue: 1 },
        });
        await flushMicrotasks();
        hook.result.current.selectSession("work");
        ws.message({
          type: "approval.request",
          approvalId: "decision",
          sessionId: "work",
          title: "Read",
          body: "fixture",
          risk: "low",
        });
        await failRead();
      });
      expect(hook.result.current.outputHistoryFailed).toBe(true);
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["decision"]);
      expect(hook.result.current.notice).toBeUndefined();
      expect(await hook.result.current.sendChat({ text: "held", attachments: [] })).toBe(false);
      hook.result.current.retryQueuedTurn!("draft");
      hook.result.current.resumeTurnQueue!();
      expect(sent().some((e) => ["queue.retry", "queue.resume"].includes(e.type))).toBe(false);
      mimi = true;
      await hook.rerender();
      expect(hook.result.current.activeSessionId).toBe("work");
      expect(hook.result.current.notice).toBeUndefined();
      mimi = false;
      await hook.rerender();
      expect(hook.result.current.outputHistoryFailed).toBe(true);
      await act(async () => {
        hook.result.current.respondApproval("decision", "approve");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["decision"]);
      expect(sent().some((e) => e.type === "approval.respond")).toBe(false);
      await act(async () => {
        hook.result.current.reloadHistory!();
        expect(await hook.result.current.sendChat({ text: "held", attachments: [] })).toBe(false);
        await failRead();
      });
      expect(sent().filter((e) => e.type === "session.historyView")).toHaveLength(2);
      expect(hook.result.current.outputHistoryFailed).toBe(true);
      expect(hook.result.current.approvals).toHaveLength(1);
      expect(sent().some((e) => ["chat.send", "approval.respond"].includes(e.type))).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test.each([
    ["", true],
    ["看图", true],
    ["文字", false],
    ["  ", false],
  ] as const)("ordinary web chat sends text %j with image %s", async (text, image) => {
    const { hook, ws, sent } = await connected();
    const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    const file = new File([Uint8Array.from(atob(gif), (c) => c.charCodeAt(0))], "pixel.gif", {
      type: "image/gif",
    });
    try {
      let pending!: Promise<boolean>;
      await act(async () => {
        pending = hook.result.current.sendChat({
          text,
          attachments: image ? [{ clientId: "picture", file }] : [],
        });
        await flushMicrotasks();
      });
      const requests = sent().filter((event) => event.type === "chat.send");
      if (!image && !text.trim()) {
        expect(requests).toEqual([]);
        expect(await pending).toBe(false);
        return;
      }
      expect(requests).toHaveLength(1);
      const [request] = requests;
      expect(request.text).toBe(text);
      expect(request.attachments).toEqual(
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
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientMessageId: request.clientMessageId,
          sessionId: "session-1",
          cwd: null,
        });
        expect(await pending).toBe(true);
      });
    } finally {
      await hook.unmount();
    }
  });

  test("verified lazy history prepends older rows, keeps reload receipts and exposes recoverable detail errors", async () => {
    const { hook, ws, sent } = await connected(true);
    const cursor = (sequence: number) =>
      Buffer.from(
        JSON.stringify({
          identity: "a".repeat(64),
          hash: "b".repeat(64),
          sequence,
          offset: 100 + sequence * 10,
        }),
      ).toString("base64url");
    const users = [
      { kind: "user", id: "old", text: "older input", clientMessageId: "old-input" },
      { kind: "user", id: "new", text: "newer input", clientMessageId: "new-input" },
    ];
    const tail = [
      { kind: "assistant", id: "answer", text: "saved answer", reasoning: "", done: true },
      { kind: "tool", id: "tool", name: "Read", done: true, detailRef: "opaque-detail" },
    ];
    const page = (older = false) => ({
      status: "ok",
      viewId: "opaque-view",
      through: cursor(30),
      coverageStart: cursor(0),
      coverageIdentity: "incarnation",
      snapshot: {
        epoch: "main",
        nextSeq: 30,
        outputCursor: cursor(30),
        unpaired: false,
        incarnation: "incarnation",
        journalIdentity: "b".repeat(64),
      },
      verifiedInputIds: ["old-input", "new-input"],
      state: { sessionId: "native", run: "completed", seq: 30, liveByAgent: {} },
      totalItems: 4,
      start: older ? 0 : 2,
      end: older ? 2 : 4,
      items: older ? users : tail,
      ...(older ? {} : { before: "older-page" }),
    });
    const respondInitial = async () => {
      const selected = sent().findLast((event) => event.type === "session.select");
      ws.message({
        type: "session.recovery.ready",
        sessionId: "native",
        recoveryId: selected.recoveryId,
        ok: true,
        journalRequired: true,
      });
      await flushMicrotasks();
      const read = sent().findLast((event) => event.type === "session.historyView");
      ws.message({ ...read, result: page() });
      await flushMicrotasks();
    };
    try {
      await act(async () => {
        ws.message({ type: "auth.ok", capabilities: { outputJournal: 1, historyView: 1 } });
        await flushMicrotasks();
        hook.result.current.selectSession("native");
        await respondInitial();
      });
      expect(hook.result.current.chat.items.map((item) => item.id)).toEqual(["answer", "tool"]);
      expect(hook.result.current.historyHasEarlier).toBe(true);
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(sent().some((event) => event.type === "session.outputJournal")).toBe(false);
      await act(async () => {
        const older = hook.result.current.loadEarlierHistory!();
        await flushMicrotasks();
        const read = sent().findLast((event) => event.type === "session.historyView");
        expect(read.before).toBe("older-page");
        ws.message({ ...read, result: page(true) });
        await older;
        await flushMicrotasks();
      });
      expect(hook.result.current.chat.items.map((item) => item.id)).toEqual([
        "old",
        "new",
        "answer",
        "tool",
      ]);
      expect(hook.result.current.historyHasEarlier).toBe(false);
      await act(async () => {
        hook.result.current.reloadHistory!();
        await respondInitial();
      });
      // Recorded users outside the new tail must not be mistaken for pending sends.
      expect(hook.result.current.chat.items.map((item) => item.id)).toEqual(["answer", "tool"]);
      await act(async () => {
        const older = hook.result.current.loadEarlierHistory!().catch((error) => error);
        await flushMicrotasks();
        const read = sent().findLast((event) => event.type === "session.historyView");
        ws.message({ ...read, result: { status: "incomplete" } });
        expect(await older).toBeInstanceOf(Error);
        await flushMicrotasks();
      });
      expect(hook.result.current.historyEarlierError).toBeTruthy();
      expect(hook.result.current.historyLoadingEarlier).toBe(false);
      expect(hook.result.current.chat.items).toHaveLength(2);
      expect(
        sent().some((event) => event.type === "chat.send" || event.type === "approval.respond"),
      ).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  for (const complete of [true, false]) {
    test(`unneeded repair retries one ordinary read and ${complete ? "unlocks only after fresh proof" : "keeps failed reads fenced"}`, async () => {
      const { hook, ws, sent } = await connected(true);
      const unavailable = (read: Record<string, unknown>) => ({
        ...read,
        page: { version: 1, status: "unavailable", frames: [], complete: false },
        snapshot: { epoch: "old", nextSeq: 1, unpaired: true },
      });
      try {
        await act(async () => {
          hook.result.current.selectSession("native");
          const selected = sent().findLast((event) => event.type === "session.select");
          ws.message({
            type: "session.recovery.ready",
            sessionId: "native",
            recoveryId: selected.recoveryId,
            ok: true,
          });
          await flushMicrotasks();
          ws.message(
            unavailable(sent().findLast((event) => event.type === "session.outputJournal")),
          );
          await flushMicrotasks();
        });
        expect(hook.result.current.outputHistoryFailed).toBe(true);
        const selections = sent().filter((event) => event.type === "session.select").length;
        await act(async () => {
          const checking = hook.result.current.getSessionOutputRecoveryPlan!("native");
          const request = sent().findLast((event) => event.type === "session.outputRecovery.plan");
          ws.message({
            ...request,
            result: { status: "blocked", sessionId: "native", reason: "not_needed" },
          });
          await checking;
          await flushMicrotasks();
        });
        expect(sent().filter((event) => event.type === "session.select")).toHaveLength(
          selections + 1,
        );
        expect(hook.result.current.outputHistoryFailed).toBe(true);
        expect(hook.result.current.loading.sessionHistory).toBe(true);
        expect(
          await hook.result.current.sendChat({ text: "retained draft", attachments: [] }),
        ).toBe(false);
        await act(async () => {
          const selected = sent().findLast((event) => event.type === "session.select");
          ws.message({
            type: "session.recovery.ready",
            sessionId: "native",
            recoveryId: selected.recoveryId,
            ok: true,
          });
          await flushMicrotasks();
          const read = sent().findLast((event) => event.type === "session.outputJournal");
          if (!complete) {
            ws.message(unavailable(read));
          } else {
            const cursor = (sequence: number) =>
              Buffer.from(
                JSON.stringify({
                  identity: "a".repeat(64),
                  hash: "b".repeat(64),
                  sequence,
                  offset: sequence * 100,
                }),
              ).toString("base64url");
            ws.message({
              ...read,
              page: {
                version: 1,
                status: "ok",
                from: cursor(0),
                through: cursor(1),
                next: cursor(1),
                coverageStart: cursor(0),
                legacyBaseThroughEventId: "base",
                frames: [
                  {
                    cursor: cursor(1),
                    sequence: 1,
                    event: { type: "text_delta", text: "reloaded saved answer" },
                  },
                ],
                complete: true,
              },
              legacyBaseComplete: true,
              legacyBase: {
                throughEventId: "base",
                events: [{ type: "session_started", sessionId: "native" }],
              },
              snapshot: { epoch: "fresh", nextSeq: 2, unpaired: false, outputCursor: cursor(1) },
            });
          }
          await flushMicrotasks();
        });
        expect(hook.result.current.outputHistoryFailed).toBe(!complete);
        expect(hook.result.current.loading.sessionHistory).toBe(false);
        expect(sent().filter((event) => event.type === "session.select")).toHaveLength(
          selections + 1,
        );
        expect(
          sent().some((event) =>
            ["session.outputRecovery.apply", "chat.send", "approval.respond"].includes(event.type),
          ),
        ).toBe(false);
      } finally {
        await hook.unmount();
      }
    });
  }

  test("a not-needed plan cannot reload a selection changed before its promise resumes", async () => {
    const { hook, ws, sent } = await connected(true);
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
        const selected = sent().findLast((event) => event.type === "session.select");
        ws.message({
          type: "session.recovery.ready",
          sessionId: "native",
          recoveryId: selected.recoveryId,
          ok: true,
        });
        await flushMicrotasks();
        const read = sent().findLast((event) => event.type === "session.outputJournal");
        ws.message({
          ...read,
          page: { version: 1, status: "unavailable", frames: [], complete: false },
          snapshot: { epoch: "old", nextSeq: 1, unpaired: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.outputHistoryFailed).toBe(true);
      const before = sent().filter(
        (event) => event.type === "session.select" && event.sessionId === "native",
      ).length;
      await act(async () => {
        const checking = hook.result.current.getSessionOutputRecoveryPlan!("native");
        const request = sent().findLast((event) => event.type === "session.outputRecovery.plan");
        ws.message({
          ...request,
          result: { status: "blocked", sessionId: "native", reason: "not_needed" },
        });
        hook.result.current.selectSession("other");
        await checking;
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("other");
      expect(
        sent().filter((event) => event.type === "session.select" && event.sessionId === "native"),
      ).toHaveLength(before);
      expect(
        sent().filter((event) => event.type === "session.select" && event.sessionId === "other"),
      ).toHaveLength(1);
      expect(sent().some((event) => event.type === "session.outputRecovery.apply")).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("explicit repair keeps old writes fenced until a fresh complete journal joins", async () => {
    const { hook, ws, sent } = await connected(true);
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
        const selected = sent().findLast((event) => event.type === "session.select");
        ws.message({
          type: "session.recovery.ready",
          sessionId: "native",
          recoveryId: selected.recoveryId,
          ok: true,
        });
        await flushMicrotasks();
        const read = sent().findLast((event) => event.type === "session.outputJournal");
        ws.message({
          ...read,
          page: { version: 1, status: "unavailable", frames: [], complete: false },
          snapshot: { epoch: "old", nextSeq: 1, unpaired: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.outputHistoryFailed).toBe(true);
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(await hook.result.current.sendChat({ text: "held draft", attachments: [] })).toBe(
        false,
      );
      const approval = {
        type: "approval.request",
        approvalId: "old-decision",
        title: "Write",
        body: "fixture",
        risk: "low",
      };
      await act(async () => {
        ws.message(approval);
      });
      // An ordinary read retry may still restore a valid pending card; repair retires it.
      expect(hook.result.current.approvals).toHaveLength(1);
      let applying!: Promise<unknown>;
      const cancels = sent().filter((event) => event.type === "session.recovery.cancel").length;
      await act(async () => {
        applying = hook.result.current.applySessionOutputRecovery!("native", {
          planId: "reviewed",
          acceptHistoricalGap: true,
        });
        const request = sent().findLast((event) => event.type === "session.outputRecovery.apply");
        ws.message({
          ...request,
          result: { status: "applied", sessionId: "native", historicalGap: true },
        });
        await applying;
      });
      expect(hook.result.current.outputHistoryFailed).toBe(true);
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      expect(sent().filter((event) => event.type === "session.recovery.cancel")).toHaveLength(
        cancels,
      );
      expect(await hook.result.current.sendChat({ text: "still held", attachments: [] })).toBe(
        false,
      );
      await act(async () => {
        const selected = sent().findLast((event) => event.type === "session.select");
        ws.message({
          type: "session.recovery.ready",
          sessionId: "native",
          recoveryId: selected.recoveryId,
          ok: true,
        });
        await flushMicrotasks();
        const read = sent().findLast((event) => event.type === "session.outputJournal");
        const cursor = (sequence: number) =>
          Buffer.from(
            JSON.stringify({
              identity: "a".repeat(64),
              hash: "b".repeat(64),
              sequence,
              offset: sequence * 100,
            }),
          ).toString("base64url");
        ws.message({
          ...read,
          page: {
            version: 1,
            status: "ok",
            from: cursor(0),
            through: cursor(1),
            next: cursor(1),
            coverageStart: cursor(0),
            legacyBaseThroughEventId: "base",
            frames: [
              {
                cursor: cursor(1),
                sequence: 1,
                event: { type: "text_delta", text: "verified history" },
              },
            ],
            complete: true,
          },
          legacyBaseComplete: true,
          legacyBase: {
            throughEventId: "base",
            events: [{ type: "session_started", sessionId: "native" }],
          },
          snapshot: {
            epoch: "fresh",
            nextSeq: 2,
            unpaired: false,
            outputCursor: cursor(1),
            historicalGap: true,
          },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.outputHistoryFailed).toBe(false);
      expect(hook.result.current.outputHistoricalGap).toBe(true);
      await act(async () => {
        ws.message(approval);
        hook.result.current.respondApproval("old-decision", "approve");
        ws.message({ ...approval, approvalId: "new-decision" });
      });
      expect(hook.result.current.approvals.map((entry) => entry.requestId)).toEqual([
        "new-decision",
      ]);
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(
        sent().some((event) =>
          ["chat.send", "approval.respond", "goal.extend"].includes(event.type),
        ),
      ).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("repair retires an unacknowledged send and late acceptance without replay", async () => {
    const { hook, ws, sent } = await connected(true);
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("No upload expected");
      },
      writable: true,
    });
    let retired = 0,
      uncertain = 0,
      rejected = 0;
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
      });
      let pending!: Promise<boolean>;
      await act(async () => {
        pending = hook.result.current.sendChat({
          text: "keep for manual review",
          attachments: [],
          onRetired: () => {
            retired++;
          },
          onUncertain: () => {
            uncertain++;
          },
          onRejected: () => {
            rejected++;
          },
        });
        await flushMicrotasks();
      });
      const message = sent().findLast((event) => event.type === "chat.send");
      expect(message).toBeTruthy();
      let applying!: Promise<unknown>;
      await act(async () => {
        applying = hook.result.current.applySessionOutputRecovery!("native", {
          planId: "review",
          acceptHistoricalGap: true,
        });
        await flushMicrotasks();
      });
      expect(await pending).toBe(false);
      expect(retired).toBe(1);
      expect(uncertain).toBe(0);
      expect(rejected).toBe(0);
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientMessageId: message.clientMessageId,
          sessionId: "native",
        });
        const request = sent().findLast((event) => event.type === "session.outputRecovery.apply");
        ws.message({
          ...request,
          result: { status: "applied", sessionId: "native", historicalGap: true },
        });
        await applying;
      });
      expect(sent().filter((event) => event.type === "chat.send")).toHaveLength(1);
      expect(hook.result.current.chat.items.some((item) => item.kind === "user")).toBe(false);
      expect(hook.result.current.outputHistoryFailed).toBe(true);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });

  test("leaving a repair selection rejects its late apply acknowledgement", async () => {
    const { hook, ws, sent } = await connected(true);
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
      });
      let outcome!: Promise<unknown>;
      await act(async () => {
        outcome = hook.result.current.applySessionOutputRecovery!("native", {
          planId: "reviewed",
          acceptHistoricalGap: true,
        }).catch((error) => error);
      });
      const request = sent().findLast((event) => event.type === "session.outputRecovery.apply");
      await act(async () => {
        hook.result.current.selectSession("other");
      });
      await act(async () => {
        ws.message({
          ...request,
          result: { status: "applied", sessionId: "native", historicalGap: true },
        });
      });
      expect(await outcome).toBeInstanceOf(Error);
      expect(hook.result.current.activeSessionId).toBe("other");
      expect(sent().findLast((event) => event.type === "session.select").sessionId).toBe("other");
    } finally {
      await hook.unmount();
    }
  });

  test("native history fallback keeps the verified selection until history arrives", async () => {
    const { hook, ws, sent } = await connected(true);
    try {
      await act(async () => {
        hook.result.current.selectSession("legacy-native");
        await flushMicrotasks();
        const select = sent().findLast((event) => event.type === "session.select");
        ws.message({
          type: "session.recovery.ready",
          sessionId: select.sessionId,
          recoveryId: select.recoveryId,
          ok: true,
        });
        await flushMicrotasks();
        const page = sent().findLast((event) => event.type === "session.outputJournal");
        ws.message({
          ...page,
          page: { version: 1, status: "unavailable", frames: [], complete: false },
          snapshot: { epoch: "host", nextSeq: 1, unpaired: false },
        });
        await flushMicrotasks();
      });
      expect(sent()).toContainEqual({ type: "session.history", sessionId: "legacy-native" });
      expect(sent().some((event) => event.type === "session.recovery.cancel")).toBe(false);
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      await act(async () => {
        ws.message({
          type: "session.history.ok",
          sessionId: "legacy-native",
          events: [
            { type: "session_started", sessionId: "legacy-native" },
            { type: "user_message", text: "older task" },
            { type: "stream_request_start" },
            { type: "text_delta", text: "saved answer" },
          ],
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(
        hook.result.current.chat.items.some(
          (item) => item.kind === "assistant" && item.text === "saved answer",
        ),
      ).toBe(true);
      await act(async () => {
        hook.result.current.selectProject("/other");
        await flushMicrotasks();
      });
      expect(sent().filter((event) => event.type === "session.recovery.cancel")).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });

  for (const rejected of ["session.select", "session.history"] as const)
    test(`a legacy ${rejected} send failure releases history loading`, async () => {
      const { hook, ws, sent } = await connected();
      try {
        const send = ws.send.bind(ws);
        ws.send = (payload) => {
          if (JSON.parse(payload).type === rejected) throw new Error("socket send failed");
          send(payload);
        };
        await act(async () => {
          hook.result.current.selectSession("native");
          await flushMicrotasks();
        });
        expect(hook.result.current.loading.sessionHistory).toBe(false);
        expect(hook.result.current.notice).toBeTruthy();
        expect(sent().some((event) => event.type === "session.history")).toBe(false);
      } finally {
        await hook.unmount();
      }
    });

  test("offline navigation after disconnect cleanup retains the selected conversation", async () => {
    const { hook, ws, sent } = await connected();
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
        ws.message({ type: "session.history.ok", sessionId: "native", events: [] });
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
      expect(hook.result.current.loading.roomHistory).toBe(false);
      expect(sent()).toHaveLength(requests);
      expect(hook.result.current.notice).toBeTruthy();
    } finally {
      await hook.unmount();
    }
  });

  test("native and CLI switches discard the previous feed loading and late catchup", async () => {
    const { hook, ws, sent } = await connected();
    try {
      await act(async () => {
        hook.result.current.selectSession("native-a");
        await flushMicrotasks();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      await act(async () => {
        hook.result.current.openCcSession("cli", "/repo", "default");
        ws.message({ type: "ccRoom.opened", sessionId: "cli", roomId: "room", status: "running" });
        ws.message({
          type: "ccRoom.transcriptSubscribed",
          roomId: "room",
          sessionId: "cli",
          active: true,
          messages: [],
          roomCursor: 0,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(hook.result.current.loading.roomHistory).toBe(true);
      const room = sent().findLast((event) => event.type === "room.history");
      await act(async () => {
        hook.result.current.selectSession("native-b");
        ws.message({
          type: "room.history.ok",
          roomId: "room",
          requestId: room.requestId,
          messages: [],
          page: { snapshotId: "old-room", throughSeq: 0, complete: true },
        });
        ws.message({ type: "session.history.ok", sessionId: "native-b", events: [] });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("native-b");
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      expect(hook.result.current.loading.roomHistory).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a CLI open is view-only and its reply carries the transcript: no separate subscribe", async () => {
    const { hook, ws, sent } = await connected();
    try {
      await act(async () => {
        hook.result.current.openCcSession("cli", "/repo", "default");
        await flushMicrotasks();
      });
      const open = sent().findLast((event) => event.type === "ccRoom.openSession");
      expect(open).toMatchObject({ sessionId: "cli", view: true, transcriptLimit: 150 });
      await act(async () => {
        ws.message({
          type: "ccRoom.opened",
          requestId: open.requestId,
          sessionId: "cli",
          roomId: "room",
          status: "idle",
          permissionMode: "default",
          transcript: {
            active: true,
            messages: [{ role: "user", text: "earlier question", ts: 1 }],
            hasMore: false,
            totalCount: 1,
            roomCursor: 7,
          },
        });
        await flushMicrotasks();
      });
      expect(sent().some((event) => event.type === "ccRoom.subscribeTranscript")).toBe(false);
      expect(hook.result.current.activeRoomId).toBe("room");
      expect(JSON.stringify(hook.result.current.chat.items)).toContain("earlier question");
      // The cheap room-log catch-up still closes the delivery race from roomCursor.
      expect(sent().findLast((event) => event.type === "room.history")).toMatchObject({
        roomId: "room",
        sinceSeq: 7,
      });
      expect(hook.result.current.loading.roomHistory).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("an open reply without a transcript (older Host) falls back to subscribeTranscript", async () => {
    const { hook, ws, sent } = await connected();
    try {
      await act(async () => {
        hook.result.current.openCcSession("cli", "/repo", "default");
        ws.message({ type: "ccRoom.opened", sessionId: "cli", roomId: "room", status: "running" });
        await flushMicrotasks();
      });
      expect(sent().findLast((event) => event.type === "ccRoom.subscribeTranscript")).toMatchObject(
        { roomId: "room", sessionId: "cli", cwd: "/repo", limit: 150 },
      );
    } finally {
      await hook.unmount();
    }
  });

  for (const feed of ["native", "cli"] as const)
    test(`disconnect clears cancelled ${feed} history loading`, async () => {
      const { hook, ws } = await connected(true);
      try {
        await act(async () => {
          if (feed === "native") hook.result.current.selectSession("native");
          else {
            hook.result.current.openCcSession("cli", "/repo", "default");
            ws.message({
              type: "ccRoom.opened",
              sessionId: "cli",
              roomId: "room",
              status: "running",
            });
          }
          await flushMicrotasks();
        });
        expect(
          hook.result.current.loading[feed === "native" ? "sessionHistory" : "roomHistory"],
        ).toBe(true);
        await act(async () => {
          ws.close();
          await flushMicrotasks();
        });
        expect(hook.result.current.loading.sessionHistory).toBe(false);
        expect(hook.result.current.loading.roomHistory).toBe(false);
      } finally {
        await hook.unmount();
      }
    });

  test("foreground event bursts retain the in-flight selected recovery", async () => {
    const { hook, ws, sent } = await connected(true);
    try {
      await act(async () => {
        hook.result.current.selectSession("native");
        await flushMicrotasks();
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("pageshow"));
        await flushMicrotasks();
      });
      expect(sent().filter((event) => event.type === "session.select")).toHaveLength(1);
      expect(sent().some((event) => event.type === "session.recovery.cancel")).toBe(false);
      expect(hook.result.current.loading.sessionHistory).toBe(true);
      const select = sent().findLast((event) => event.type === "session.select");
      await act(async () => {
        ws.message({ ...select, type: "session.recovery.ready", ok: false });
        await flushMicrotasks();
      });
      expect(hook.result.current.loading.sessionHistory).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("reselecting or creating a chat retires the old read without revoking the new selection", async () => {
    const { hook, sent } = await connected(true);
    try {
      await act(async () => {
        hook.result.current.selectSession("previous");
        hook.result.current.selectSession("previous");
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      expect(
        sent()
          .map((event) => event.type)
          .filter((type) =>
            ["session.select", "session.create", "session.recovery.cancel"].includes(type),
          ),
      ).toEqual(["session.select", "session.select", "session.create"]);
    } finally {
      await hook.unmount();
    }
  });

  test("foreground keeps a confirmed unsent draft empty until a real send attempt needs reconciliation", async () => {
    const { hook, ws, sent } = await connected(true);
    const now = spyOn(Date, "now").mockReturnValue(1000);
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("no network expected");
      },
      writable: true,
    });
    try {
      await act(async () => {
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      const create = sent().findLast((event) => event.type === "session.create");
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientRequestId: create.clientRequestId,
          sessionId: "host-minted-empty",
          cwd: null,
        });
        await flushMicrotasks();
      });
      now.mockReturnValue(2000);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        hook.result.current.reloadHistory?.();
        await flushMicrotasks();
      });
      expect(sent().filter((event) => event.type === "session.select")).toHaveLength(0);
      expect(hook.result.current.loading.sessionHistory).toBe(false);
      let message!: Promise<boolean>;
      await act(async () => {
        message = hook.result.current.sendChat({ text: "fixture", attachments: [] });
        await flushMicrotasks();
      });
      const send = sent().findLast((event) => event.type === "chat.send");
      await act(async () => {
        ws.message({
          type: "chat.uncertain",
          sessionId: "host-minted-empty",
          clientMessageId: send.clientMessageId,
          message: "admission unknown",
        });
        await flushMicrotasks();
      });
      expect(await message).toBe(false);
      now.mockReturnValue(4000);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(sent().filter((event) => event.type === "session.select")).toHaveLength(1);
      expect(hook.result.current.loading.sessionHistory).toBe(true);
    } finally {
      now.mockRestore();
      restoreFetch();
      await hook.unmount();
    }
  });

  for (const source of ["foreground", "accepted"] as const)
    test(`an immediate ${source} recovery send failure cannot leave loading true`, async () => {
      const { hook, ws, sent } = await connected(true);
      const now = spyOn(Date, "now").mockReturnValue(1000);
      try {
        await act(async () => {
          hook.result.current.selectSession("native");
          const select = sent().findLast((event) => event.type === "session.select");
          ws.message({ ...select, type: "session.recovery.ready", ok: false });
          await flushMicrotasks();
        });
        const send = ws.send.bind(ws);
        ws.send = (payload) => {
          if (JSON.parse(payload).type === "session.select") throw new Error("socket send failed");
          send(payload);
        };
        now.mockReturnValue(2000);
        await act(async () => {
          if (source === "foreground") window.dispatchEvent(new Event("focus"));
          else
            ws.message({ type: "chat.accepted", sessionId: "external", modelKey: "codex:fixture" });
          await flushMicrotasks();
        });
        expect(hook.result.current.loading.sessionHistory).toBe(false);
        expect(hook.result.current.outputHistoryFailed).toBe(true);
        expect(hook.result.current.notice).toBeUndefined();
      } finally {
        now.mockRestore();
        await hook.unmount();
      }
    });
});

describe("useRemoteApp session catalog pages", () => {
  test("appends pages, ignores health snapshots, and fences a late page after changing projects", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const latestRequest = () =>
      ws.sent
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "session.list" && event.requestId)
        .at(-1)!;
    const row = (id: string, cwd = "/a") => ({
      id,
      cwd,
      title: id,
      updatedAt: 1,
      origin: "desktop",
    });
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        ws.message({
          type: "room.projects.ok",
          projects: [
            {
              id: "a",
              path: "/a",
              name: "A",
              roots: [
                { id: "a-main", path: "/a", name: "A", role: "primary" },
                { id: "a-extra", path: "/extra", name: "extra", role: "secondary" },
              ],
            },
          ],
        });
        await flushMicrotasks();
        hook.result.current.refreshSessions(["/a", "/extra"]);
        await flushMicrotasks();
      });
      const first = latestRequest();
      expect(first.cwds).toEqual(["/a", "/extra"]);
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: first.requestId,
          sessions: [row("a1")],
          nextCursor: "page-2",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.sessionsHasMore).toBe(true);
      await act(async () => {
        hook.result.current.loadMoreSessions!();
        await flushMicrotasks();
      });
      const second = latestRequest();
      expect(second.cursor).toBe("page-2");
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          sessions: [row("health")],
          nextCursor: "health-page",
        });
        ws.message({
          type: "session.list.ok",
          requestId: second.requestId,
          sessions: [row("a1"), row("a2")],
          nextCursor: "page-3",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.sessions.map((item) => item.id)).toEqual(["a1", "a2"]);
      await act(async () => {
        hook.result.current.selectProject("a");
        await flushMicrotasks();
      });
      expect(latestRequest().requestId).toBe(second.requestId);
      expect(hook.result.current.sessions.map((item) => item.id)).toEqual(["a1", "a2"]);
      await act(async () => {
        hook.result.current.loadMoreSessions!();
        await flushMicrotasks();
      });
      const late = latestRequest();
      await act(async () => {
        hook.result.current.refreshSessions(["/b"]);
        await flushMicrotasks();
      });
      const current = latestRequest();
      expect(hook.result.current.sessions).toEqual([]);
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: current.requestId,
          sessions: [row("b1", "/b")],
          nextCursor: null,
        });
        ws.message({
          type: "session.list.ok",
          requestId: late.requestId,
          sessions: [row("a3")],
          nextCursor: null,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.sessions.map((item) => item.id)).toEqual(["b1"]);
      expect(hook.result.current.sessionsHasMore).toBe(false);
      expect(hook.result.current.loading.sessions).toBe(false);
    } finally {
      await hook.unmount();
    }
  });
});

test("the initial active external session establishes viewer selection before its first send", async () => {
  setupBrowser();
  const hook = await renderHook(() => useRemoteApp());
  try {
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        capabilities: { outputJournal: 1 },
      });
      await flushMicrotasks();
      const list = ws.sent
        .map((line) => JSON.parse(line))
        .findLast((event) => event.type === "session.list");
      ws.message({
        type: "session.list.ok",
        requestId: list?.requestId,
        nextCursor: null,
        activeSessionId: "saved-codex",
        sessions: [
          {
            id: "saved-codex",
            title: "Saved",
            cwd: "/project",
            updatedAt: 1,
            provider: "codex",
            model: "fixture",
          },
        ],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeSessionId).toBe("saved-codex");
    const selection = ws.sent
      .map((line) => JSON.parse(line))
      .findLast((event) => event.type === "session.select");
    expect(selection).toMatchObject({ sessionId: "saved-codex", recoveryId: expect.any(String) });
    expect(hook.result.current.loading.sessionHistory).toBe(true);
    const before = ws.sent.length;
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        nextCursor: null,
        activeSessionId: "other-tab",
        sessions: [],
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeSessionId).toBe("saved-codex");
    expect(
      ws.sent
        .slice(before)
        .map((line) => JSON.parse(line))
        .some((event) => event.type === "session.select"),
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
      const lastCreate = () =>
        ws.sent
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "session.create")
          .at(-1)!;
      try {
        await act(async () => {
          ws.open();
          ws.message({ type: "auth.ok" });
          await flushMicrotasks();
          hook.result.current.newSession({ projectId: null });
          await flushMicrotasks();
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
          await act(async () => {
            ws.open();
            ws.message({ type: "auth.ok" });
            await flushMicrotasks();
          });
        }
        await act(async () => {
          ws.message({
            type: "chat.accepted",
            clientRequestId: first.clientRequestId,
            sessionId: "late-session",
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
            cwd: null,
          });
          await flushMicrotasks();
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
    const answeredLists = new Set<string>();
    const list = async (activeId: string, cwd: string, omit = false) => {
      await act(async () => {
        let request = ws.sent
          .map((line) => JSON.parse(line))
          .findLast((event) => event.type === "session.list");
        if (!request || answeredLists.has(request.requestId)) {
          hook.result.current.app.refreshSessions();
          await flushMicrotasks();
          request = ws.sent
            .map((line) => JSON.parse(line))
            .findLast((event) => event.type === "session.list");
        }
        expect(request?.requestId).toBeString();
        answeredLists.add(request.requestId);
        const rows = [
          { id: "s1", title: "First", cwd: activeId === "s1" ? cwd : "/primary", updatedAt: 1 },
          { id: "s2", title: "Second", cwd: activeId === "s2" ? cwd : "/other", updatedAt: 2 },
        ];
        ws.message({
          type: "session.list.ok",
          requestId: request.requestId,
          nextCursor: null,
          activeSessionId: activeId,
          sessions: omit
            ? []
            : rows.filter((row) => !request.cwds || request.cwds.includes(row.cwd)),
        });
        await flushMicrotasks();
      });
    };
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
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
      await flushMicrotasks();
    });
    await list("s1", "/primary");
    const select = async (id: string) =>
      act(async () => {
        hook.result.current.controller.selectSession(id);
        await flushMicrotasks();
      });
    return {
      hook,
      ws,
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
      await act(async () => {
        reconnected.open();
        reconnected.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
      await act(async () => {
        const request = reconnected.sent
          .map((line) => JSON.parse(line))
          .findLast((event) => event.type === "session.list");
        expect(request?.requestId).toBeString();
        reconnected.message({
          type: "session.list.ok",
          requestId: request.requestId,
          nextCursor: null,
          activeSessionId: "s1",
          sessions: [],
        });
        await flushMicrotasks();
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
      expect(f.hook.result.current.app.activeCwd).toBe("/secondary");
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
          pending === "ack" ? "chat.send" : "attachment.upload.begin",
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

describe("useRemoteApp Main process epochs", () => {
  async function connectedSession(oldEpoch?: string, seedTool = false) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const firstSocket = FakeWebSocket.instances[0]!;
    await act(async () => {
      firstSocket.open();
      firstSocket.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectSession("s1");
      await flushMicrotasks();
    });
    await act(async () => {
      for (const [seq, event] of [
        [1, { type: "stream_request_start", turnNumber: 1 }],
        [2, { type: "text_delta", text: "old answer" }],
        ...(seedTool
          ? ([
              [
                3,
                {
                  type: "tool_use_start",
                  toolCall: { id: "call-1", toolName: "Read", args: { path: "old.txt" } },
                },
              ],
            ] as const)
          : []),
        // The old Main domain has a contiguous prefix; a real missing sequence
        // now deliberately leaves the transport behind its recovery barrier.
        ...Array.from(
          { length: seedTool ? 97 : 98 },
          (_, index) =>
            [
              index + (seedTool ? 4 : 3),
              { type: "session_title", title: "existing history" },
            ] as const,
        ),
      ] as const) {
        firstSocket.message({
          type: "session.stream",
          sessionId: "s1",
          seq,
          event,
          ...(oldEpoch ? { epoch: oldEpoch } : {}),
        });
      }
      await flushMicrotasks();
    });
    expect(hook.result.current.chat.items).toContainEqual(
      expect.objectContaining({ kind: "assistant", text: "old answer", done: seedTool }),
    );
    expect(hook.result.current.chat.run).toBe("running");
    if (seedTool)
      expect(hook.result.current.chat.items).toContainEqual(
        expect.objectContaining({ kind: "tool", id: "call-1", done: false }),
      );
    await act(async () => {
      firstSocket.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const ws = FakeWebSocket.instances[1]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    expect(ws.sent.map((line) => JSON.parse(line))).toContainEqual({
      type: "session.sync",
      sessionId: "s1",
      sinceSeq: 100,
      ...(oldEpoch ? { epoch: oldEpoch } : {}),
    });
    return { hook, ws, firstSocket };
  }

  const snapshot = {
    type: "session.snapshot",
    sessionId: "s1",
    epoch: "epoch-b",
    // A fresh Main can attach after generation began; its first observed
    // delta must still never join an unfinished old-domain assistant.
    entries: [
      { seq: 1, event: { type: "text_delta", text: "new prefix " } },
      { seq: 2, event: { type: "text_delta", text: "tail" } },
      { seq: 3, event: { type: "turn_complete", reason: "completed" } },
    ],
    nextSeq: 4,
  };

  for (const oldEpoch of ["epoch-a", undefined]) {
    for (const order of ["snapshot-first", "live-first"] as const) {
      test(`${oldEpoch ?? "legacy"} seq 100 -> epoch-b seq 1: ${order} preserves both replies`, async () => {
        const { hook, ws, firstSocket } = await connectedSession(oldEpoch);
        try {
          if (order === "live-first") {
            await act(async () => {
              ws.message({
                type: "session.stream",
                sessionId: "s1",
                epoch: "epoch-b",
                ...snapshot.entries[1],
              });
              await flushMicrotasks();
            });
            expect(ws.sent.map((line) => JSON.parse(line))).toContainEqual({
              type: "session.sync",
              sessionId: "s1",
              sinceSeq: 0,
              epoch: "epoch-b",
            });
            expect(
              hook.result.current.chat.items
                .filter((item) => item.kind === "assistant")
                .map((item) => item.text),
            ).toEqual(["old answer"]);
          }
          await act(async () => {
            ws.message(snapshot);
            for (const entry of snapshot.entries)
              ws.message({ type: "session.stream", sessionId: "s1", epoch: "epoch-b", ...entry });
            ws.message(snapshot);
            // Retired sockets cannot replace the current epoch/cursor.
            firstSocket.message({
              type: "session.stream",
              sessionId: "s1",
              epoch: "epoch-a",
              seq: 999,
              event: { type: "text_delta", text: "late old packet" },
            });
            await flushMicrotasks();
          });
          expect(
            hook.result.current.chat.items
              .filter((item) => item.kind === "assistant")
              .map((item) => ({ text: item.text, done: item.done })),
          ).toEqual([
            { text: "old answer", done: true },
            { text: "new prefix tail", done: true },
          ]);
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await flushMicrotasks();
          });
          expect(
            ws.sent
              .map((line) => JSON.parse(line))
              .filter((event) => event.type === "session.sync")
              .at(-1),
          ).toEqual({ type: "session.sync", sessionId: "s1", sinceSeq: 3, epoch: "epoch-b" });
        } finally {
          await hook.unmount();
        }
      });
    }
  }

  test("a legacy filtered reply after learning an epoch requests a full prefix", async () => {
    const { hook, ws } = await connectedSession();
    try {
      await act(async () => {
        ws.message({ ...snapshot, entries: [] });
        await flushMicrotasks();
      });
      expect(ws.sent.map((line) => JSON.parse(line))).toContainEqual({
        type: "session.sync",
        sessionId: "s1",
        sinceSeq: 0,
        epoch: "epoch-b",
      });
      await act(async () => {
        ws.message(snapshot);
        // A later missing epoch packet keeps the learned epoch for resync.
        ws.message({
          type: "session.stream",
          sessionId: "s1",
          seq: 4,
          event: { type: "session_title", title: "new title" },
        });
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(
        hook.result.current.chat.items
          .filter((item) => item.kind === "assistant")
          .map((item) => item.text),
      ).toEqual(["old answer", "new prefix tail"]);
      expect(
        ws.sent
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "session.sync")
          .at(-1),
      ).toEqual({ type: "session.sync", sessionId: "s1", sinceSeq: 4, epoch: "epoch-b" });
    } finally {
      await hook.unmount();
    }
  });

  test("an evicted new-epoch prefix stays unapplied and leaves old visible content intact", async () => {
    const { hook, ws } = await connectedSession("epoch-a");
    try {
      await act(async () => {
        ws.message({
          type: "session.stream",
          sessionId: "s1",
          epoch: "epoch-b",
          seq: 2001,
          event: { type: "text_delta", text: "missing prefix tail" },
        });
        ws.message({
          ...snapshot,
          entries: [{ seq: 2001, event: { type: "text_delta", text: "missing prefix tail" } }],
          nextSeq: 2002,
        });
        await flushMicrotasks();
      });
      expect(
        hook.result.current.chat.items
          .filter((item) => item.kind === "assistant")
          .map((item) => item.text),
      ).toEqual(["old answer"]);
      expect(hook.result.current.notice).toContain("会话记录恢复未完成");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(
        ws.sent
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "session.sync")
          .at(-1),
      ).toEqual({ type: "session.sync", sessionId: "s1", sinceSeq: 0, epoch: "epoch-b" });
    } finally {
      await hook.unmount();
    }
  });

  test("tool ids reused by a new Main cannot mutate retained old tool history", async () => {
    const { hook, ws } = await connectedSession("epoch-a", true);
    try {
      await act(async () => {
        ws.message({
          ...snapshot,
          entries: [
            {
              seq: 1,
              event: {
                type: "tool_use_start",
                toolCall: { id: "call-1", toolName: "Read", args: { path: "new.txt" } },
              },
            },
            {
              seq: 2,
              event: { type: "tool_result", result: { id: "call-1", result: "new result" } },
            },
          ],
          nextSeq: 3,
        });
        await flushMicrotasks();
      });
      const tools = hook.result.current.chat.items.filter((item) => item.kind === "tool");
      expect(tools).toHaveLength(2);
      expect(tools[0]).toMatchObject({ args: { path: "old.txt" }, result: undefined });
      expect(tools[1]).toMatchObject({
        id: "call-1",
        args: { path: "new.txt" },
        result: "new result",
      });
    } finally {
      await hook.unmount();
    }
  });

  for (const savedReply of ["saved history", "new prefix tailmore"]) {
    test(`a background epoch change keeps unpaired durable history (${savedReply})`, async () => {
      const { hook, ws } = await connectedSession("epoch-a");
      try {
        await act(async () => {
          ws.message({
            type: "session.stream",
            sessionId: "s2",
            epoch: "epoch-a",
            seq: 100,
            event: { type: "text_delta", text: "background old" },
          });
          ws.message({
            type: "session.stream",
            sessionId: "s2",
            epoch: "epoch-b",
            seq: 2,
            event: { type: "text_delta", text: "tail" },
          });
          hook.result.current.selectSession("s2");
          await flushMicrotasks();
        });
        await act(async () => {
          ws.message({
            type: "session.stream",
            sessionId: "s2",
            epoch: "epoch-b",
            seq: 3,
            event: { type: "text_delta", text: "more" },
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.chat.items).toEqual([]);
        await act(async () => {
          ws.message({
            type: "session.history.ok",
            sessionId: "s2",
            events: [
              { type: "text_delta", text: savedReply },
              { type: "turn_complete", reason: "completed" },
            ],
          });
          await flushMicrotasks();
        });
        await act(async () => {
          ws.message({
            ...snapshot,
            sessionId: "s2",
            entries: [
              ...snapshot.entries.slice(0, 2),
              { seq: 3, event: { type: "text_delta", text: "more" } },
              { seq: 4, event: { type: "turn_complete", reason: "completed" } },
            ],
            nextSeq: 5,
          });
          await flushMicrotasks();
        });
        expect(
          hook.result.current.chat.items
            .filter((item) => item.kind === "assistant")
            .map((item) => item.text),
        ).toEqual([savedReply]);
        expect(hook.result.current.notice).toContain("已恢复保存的聊天记录");
        await act(async () => {
          // A later Main may be the first to identify its epoch after this
          // durable read. Its log still has no association with that history.
          ws.message({
            ...snapshot,
            sessionId: "s2",
            epoch: "epoch-c",
            entries: [
              { seq: 1, event: { type: "text_delta", text: savedReply } },
              { seq: 2, event: { type: "turn_complete", reason: "completed" } },
            ],
            nextSeq: 3,
          });
          await flushMicrotasks();
        });
        expect(
          hook.result.current.chat.items.filter((item) => item.kind === "assistant"),
        ).toHaveLength(1);
        await act(async () => {
          ws.message({
            type: "session.stream",
            sessionId: "s2",
            epoch: "epoch-c",
            seq: 5,
            event: { type: "stream_request_start", agentId: "child" },
          });
          ws.message({
            type: "session.stream",
            sessionId: "s2",
            epoch: "epoch-c",
            seq: 6,
            event: { type: "text_delta", agentId: "child", text: "unpaired child tail" },
          });
          window.dispatchEvent(new Event("focus"));
          await flushMicrotasks();
        });
        expect(
          hook.result.current.chat.items.filter((item) => item.kind === "assistant"),
        ).toHaveLength(1);
        expect(ws.sent.map((line) => JSON.parse(line)).at(-1)).toEqual({
          type: "session.history",
          sessionId: "s2",
        });
        await act(async () => {
          ws.message({ type: "error", message: "History temporarily unavailable" });
          window.dispatchEvent(new Event("focus"));
          // A top-level start before the requested history returns is still
          // unpaired, because that asynchronous read may already include it.
          ws.message({
            type: "session.stream",
            sessionId: "s2",
            epoch: "epoch-c",
            seq: 7,
            event: { type: "stream_request_start" },
          });
          await flushMicrotasks();
        });
        expect(
          hook.result.current.chat.items.filter((item) => item.kind === "assistant"),
        ).toHaveLength(1);
        expect(
          ws.sent
            .map((line) => JSON.parse(line))
            .filter((event) => event.type === "session.history" && event.sessionId === "s2"),
        ).toHaveLength(3);
        const savedHistory = {
          type: "session.history.ok",
          sessionId: "s2",
          events: [
            { type: "text_delta", text: savedReply },
            { type: "turn_complete", reason: "completed" },
          ],
        };
        await act(async () => {
          ws.message(savedHistory);
          for (const [seq, event] of [
            [8, { type: "stream_request_start" }],
            [9, { type: "text_delta", text: "fresh reply" }],
            [10, { type: "turn_complete", reason: "completed" }],
          ] as const)
            ws.message({ type: "session.stream", sessionId: "s2", epoch: "epoch-c", seq, event });
          // A previously ignored snapshot and a late history retry cannot
          // reintroduce old replies or wipe the fresh turn after the boundary.
          ws.message({ ...snapshot, sessionId: "s2", epoch: "epoch-c" });
          ws.message(savedHistory);
          window.dispatchEvent(new Event("focus"));
          await flushMicrotasks();
        });
        expect(
          hook.result.current.chat.items
            .filter((item) => item.kind === "assistant")
            .map((item) => item.text),
        ).toEqual([savedReply, "fresh reply"]);
        expect(ws.sent.map((line) => JSON.parse(line)).at(-1)).toEqual({
          type: "session.sync",
          sessionId: "s2",
          sinceSeq: 10,
          epoch: "epoch-c",
        });
      } finally {
        await hook.unmount();
      }
    });
  }
});

describe("useRemoteApp session unread", () => {
  test("非当前 session 的 seq 前进标未读,切到该 session 后清除", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;

    await act(async () => {
      ws.open();
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        activeSessionId: "s1",
        sessions: [
          {
            id: "s1",
            title: "当前会话",
            cwd: "/repo",
            updatedAt: 1,
            origin: "desktop",
          },
          {
            id: "s2",
            title: "后台会话",
            cwd: "/repo",
            updatedAt: 2,
            origin: "desktop",
          },
        ],
      });
      await flushMicrotasks();
    });

    await act(async () => {
      hook.result.current.selectSession("s1");
      await flushMicrotasks();
    });
    expect(hook.result.current.unreadSessionIds.has("s2")).toBe(false);

    await act(async () => {
      ws.message({
        type: "session.stream",
        sessionId: "s2",
        seq: 1,
        event: { type: "text_delta", text: "新内容" },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.unreadSessionIds.has("s2")).toBe(true);
    expect(hook.result.current.chat.items.some((item) => item.kind === "assistant")).toBe(false);

    await act(async () => {
      ws.message({
        type: "session.stream",
        sessionId: "s1",
        seq: 1,
        event: { type: "stream_request_start", turnNumber: 1 },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.unreadSessionIds.has("s1")).toBe(false);
    expect(hook.result.current.chat.items.some((item) => item.kind === "assistant")).toBe(true);

    await act(async () => {
      hook.result.current.selectSession("s2");
      await flushMicrotasks();
    });
    expect(hook.result.current.unreadSessionIds.has("s2")).toBe(false);

    await hook.unmount();
  });

  test("后台 session 的 unread seq 不污染 appliedSeqRef,打开后 snapshot 仍可补回且去重", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;

    await act(async () => {
      ws.open();
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "session.list.ok",
        activeSessionId: "s1",
        sessions: [
          {
            id: "s1",
            title: "当前会话",
            cwd: "/repo",
            updatedAt: 1,
            origin: "desktop",
          },
          {
            id: "s2",
            title: "后台会话",
            cwd: "/repo",
            updatedAt: 2,
            origin: "desktop",
          },
        ],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectSession("s1");
      await flushMicrotasks();
    });

    await act(async () => {
      ws.message({
        type: "session.stream",
        sessionId: "s2",
        seq: 1,
        event: { type: "stream_request_start", turnNumber: 1 },
      });
      ws.message({
        type: "session.stream",
        sessionId: "s2",
        seq: 2,
        event: { type: "text_delta", text: "后台内容" },
      });
      await flushMicrotasks();
    });

    expect(hook.result.current.unreadSessionIds.has("s2")).toBe(true);
    expect(
      hook.result.current.chat.items.some((item) => "text" in item && item.text === "后台内容"),
    ).toBe(false);

    await act(async () => {
      hook.result.current.selectSession("s2");
      await flushMicrotasks();
    });
    expect(hook.result.current.unreadSessionIds.has("s2")).toBe(false);
    expect(hook.result.current.chat.items).toEqual([]);

    const snapshot = {
      type: "session.snapshot",
      sessionId: "s2",
      entries: [
        { seq: 1, event: { type: "stream_request_start", turnNumber: 1 } },
        { seq: 2, event: { type: "text_delta", text: "后台内容" } },
        { seq: 3, event: { type: "turn_complete", reason: "completed" } },
      ],
      nextSeq: 4,
    };

    await act(async () => {
      ws.message(snapshot);
      await flushMicrotasks();
    });

    const firstReplay = hook.result.current.chat.items.filter((item) => item.kind === "assistant");
    expect(firstReplay).toHaveLength(1);
    expect(firstReplay[0]).toMatchObject({ text: "后台内容", done: true });

    await act(async () => {
      ws.message(snapshot);
      await flushMicrotasks();
    });

    const secondReplay = hook.result.current.chat.items.filter((item) => item.kind === "assistant");
    expect(secondReplay).toHaveLength(1);
    expect(secondReplay[0]).toMatchObject({ text: "后台内容", done: true });

    await hook.unmount();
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
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    let pending!: Promise<boolean>;
    try {
      await act(async () => {
        first.open();
        first.message({ type: "auth.ok", capabilities: { nativeModelSelection: 1 } });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectSession("original-A");
        first.message({ type: "session.history.ok", sessionId: "original-A", events: [] });
        await flushMicrotasks();
      });
      await act(async () => {
        pending = hook.result.current.sendChat({
          text: "original task",
          attachments: [],
          nativeConnectionId: "shared-id",
        });
        await flushMicrotasks();
      });
      const sent = first.sent
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "chat.send");
      expect(sent.sessionId).toBe("original-A");
      // No chat.uncertain response supplies a Host pin: only the original frame does.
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
      await act(async () => {
        second.open();
        second.message({ type: "auth.ok", capabilities: { nativeModelSelection: 1 } });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectSession("different-B");
        second.message({ type: "session.history.ok", sessionId: "different-B", events: [] });
        await flushMicrotasks();
      });
      let retry!: Promise<boolean>;
      await act(async () => {
        retry = hook.result.current.sendChat({
          text: "original task",
          attachments: [],
          nativeConnectionId: "shared-id",
          clientMessageId: sent.clientMessageId,
        });
        await flushMicrotasks();
      });
      expect(
        second.sent
          .map((line) => JSON.parse(line))
          .filter((event) => ["chat.send", "attachment.upload.begin"].includes(event.type)),
      ).toEqual([]);
      expect(await retry).toBe(false);
      expect(hook.result.current.notice).toContain("原发送会话尚未核对或选择已改变");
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
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    let accepted!: Promise<boolean>;
    let uncertainId: string | undefined;
    try {
      await act(async () => {
        first.open();
        first.message({ type: "auth.ok", capabilities: { nativeModelSelection: 1 } });
        await flushMicrotasks();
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
        await flushMicrotasks();
      });
      const sent = first.sent
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "chat.send");
      await act(async () => {
        first.close();
        await flushMicrotasks();
      });
      expect(await accepted).toBe(false);
      expect(hook.result.current.nativeModelSelection).toBe(false);
      expect(uncertainId).toBe(sent.clientMessageId);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      const older = FakeWebSocket.instances.at(-1)!;
      expect(older).not.toBe(first);
      await act(async () => {
        older.open();
        older.message({ type: "auth.ok" });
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
            clientMessageId: sent.clientMessageId,
            onUncertain: (id) => stillUncertain.push(id),
          }),
        ).toBe(false);
      });
      expect(stillUncertain).toEqual([sent.clientMessageId]);
      expect(hook.result.current.notice).toContain("不支持这项原生模型选择");
      expect(
        older.sent.map((line) => JSON.parse(line)).filter((event) => event.type === "chat.send"),
      ).toEqual([]);
      await act(async () => {
        accepted = hook.result.current.sendChat({
          text: "independent external intent",
          attachments: [],
          modelKey: "codex/owned",
        });
        await flushMicrotasks();
      });
      const external = older.sent
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "chat.send");
      expect(external.modelKey).toBe("codex/owned");
      expect(external.nativeConnectionId).toBeUndefined();
      await act(async () => {
        older.message({
          type: "chat.accepted",
          clientMessageId: external.clientMessageId,
          sessionId: "external-owned",
        });
        expect(await accepted).toBe(true);
      });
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
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;

    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        capabilities: { nativeModelSelection: 1 },
      });
      await flushMicrotasks();
    });

    const file = new File([new Uint8Array(256 * 1024 + 1)], "large.png", {
      type: "image/png",
    });
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = hook.result.current.sendChat({
        text: "",
        nativeConnectionId: "owned-native-image",
        permissionMode: "default",
        attachments: [{ clientId: "img-1", file }],
      });
      await flushMicrotasks();
    });
    const begin = ws.sent
      .map((payload) => JSON.parse(payload))
      .find((event) => event.type === "attachment.upload.begin");
    expect(begin).toMatchObject({
      clientId: "img-1",
      name: "large.png",
      mime: "image/png",
      size: 256 * 1024 + 1,
    });

    await act(async () => hook.result.current.setPermissionMode("bypassPermissions"));

    await act(async () => {
      ws.message({
        type: "attachment.upload.ready",
        clientId: "img-1",
        uploadId: "upload-1",
        putUrl: "/api/mobile/uploads/ticket-1",
        expiresAt: Date.now() + 10_000,
      });
      await flushMicrotasks();
    });

    expect(puts).toEqual([{ url: "/api/mobile/uploads/ticket-1", size: 256 * 1024 + 1 }]);
    const chatSend = ws.sent
      .map((payload) => JSON.parse(payload))
      .find((event) => event.type === "chat.send");
    expect(chatSend).toMatchObject({
      text: "",
      nativeConnectionId: "owned-native-image",
      permissionMode: "default",
      attachments: [
        {
          transport: "upload",
          clientId: "img-1",
          uploadId: "upload-1",
          name: "large.png",
          mime: "image/png",
        },
      ],
    });
    expect(typeof chatSend.clientMessageId).toBe("string");
    let settled = false;
    void sent.then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    await act(async () => {
      ws.message({
        type: "chat.uncertain",
        clientMessageId: chatSend.clientMessageId,
        sessionId: "session-1",
        message: "Owned acceptance has not arrived",
      });
      expect(await sent).toBe(false);
    });
    await act(async () => {
      expect(
        await hook.result.current.sendChat({
          text: "",
          clientMessageId: chatSend.clientMessageId,
          nativeConnectionId: "different-native",
          permissionMode: "default",
          attachments: [{ clientId: "img-1", file }],
        }),
      ).toBe(false);
    });
    expect(
      ws.sent.map((payload) => JSON.parse(payload)).filter((event) => event.type === "chat.send"),
    ).toHaveLength(1);
    await act(async () => {
      sent = hook.result.current.sendChat({
        text: "",
        clientMessageId: chatSend.clientMessageId,
        nativeConnectionId: "owned-native-image",
        permissionMode: "default",
        attachments: [{ clientId: "img-1", file }],
      });
      await flushMicrotasks();
    });
    const retried = ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((event) => event.type === "chat.send");
    expect(retried).toHaveLength(2);
    expect(retried[1]).toEqual({ ...chatSend, sessionId: "session-1" });
    expect(puts).toHaveLength(1);
    expect(
      ws.sent
        .map((payload) => JSON.parse(payload))
        .filter((event) => event.type === "attachment.upload.begin"),
    ).toHaveLength(1);
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        clientMessageId: chatSend.clientMessageId,
        sessionId: "session-1",
        cwd: "/repo",
      });
      expect(await sent).toBe(true);
      await flushMicrotasks();
    });
    expect(hook.result.current.chat.items.at(-1)).toMatchObject({
      kind: "user",
      text: "",
      attachments: [{ name: "large.png", mime: "image/png" }],
    });

    await hook.unmount();
    restoreFetch();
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
  async function draft(
    target: { projectId: string | null; rootId?: string } = { projectId: null },
  ) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const first = FakeWebSocket.instances[0]!;
    await act(async () => {
      first.open();
      first.message({ type: "auth.ok", capabilities: { outputJournal: 1 } });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.newSession(target);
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
    return { hook, first, create };
  }
  async function reconnect(first: FakeWebSocket) {
    await act(async () => {
      first.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const next = FakeWebSocket.instances.at(-1)!;
    expect(next).not.toBe(first);
    await act(async () => {
      next.open();
      next.message({ type: "auth.ok", capabilities: { outputJournal: 1 } });
      next.message({ type: "permission.mode", sessionId: "empty-old", mode: "bypassPermissions" });
      await flushMicrotasks();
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
        expect(hook.result.current.outputHistoryFailed).toBe(false);
        expect(hook.result.current.loading.sessionHistory).toBe(false);
        expect(sent().some((event) => event.type === "chat.send")).toBe(false);
      } finally {
        await hook.unmount();
      }
    });
  }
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
        await flushMicrotasks();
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
  for (const evidence of ["uncertain-send", "persisted-row", "stream"] as const) {
    test(`${evidence} retires empty proof and reconnect uses strict existing-session recovery`, async () => {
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
            await flushMicrotasks();
          });
          const event = first.sent
            .map((line) => JSON.parse(line))
            .findLast((event) => event.type === "chat.send");
          await act(async () => {
            first.message({
              type: "chat.uncertain",
              sessionId: "empty-old",
              clientMessageId: event.clientMessageId,
              message: "admission unknown",
            });
            await flushMicrotasks();
          });
          expect(await send).toBe(false);
        } else {
          await act(async () => {
            first.message(
              evidence === "persisted-row"
                ? {
                    type: "session.list.ok",
                    sessions: [{ id: "empty-old", cwd: "/original-root", title: "fixture" }],
                  }
                : {
                    type: "session.stream",
                    sessionId: "empty-old",
                    seq: 1,
                    event: { type: "text_delta", agentId: "main", text: "fixture" },
                  },
            );
            await flushMicrotasks();
          });
        }
        const next = await reconnect(first);
        const events = next.sent.map((line) => JSON.parse(line));
        expect(events.some((event) => event.type === "session.create")).toBe(false);
        expect(events.some((event) => event.type === "chat.send")).toBe(false);
        const select = events.find((event) => event.type === "session.select");
        expect(select?.sessionId).toBe("empty-old");
        await act(async () => {
          next.message({ ...select, type: "session.recovery.ready", ok: false });
          await flushMicrotasks();
        });
        expect(hook.result.current.outputHistoryFailed).toBe(true);
      } finally {
        restoreFetch();
        await hook.unmount();
      }
    });
  }
});

describe("v2 empty draft replacement authority", () => {
  const hostId = "00000000-0000-4000-8000-000000000001";
  const root = { projectId: "work", rootId: "root", cwd: "/fixture/root" };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const auth = { type: "auth.ok", device: { id: "device-1" }, sessionReadHostId: hostId,
    workAttachmentUploads: 1 };
  const originalStream = { type: "session.stream", sessionId: "old", seq: 1, epoch: "worker",
    event: { type: "session_started", sessionId: "old" } };
  const registeredRoute = { kind: "v2", projectId: root.projectId, cwd: root.cwd };
  const frames = (ws: FakeWebSocket) => ws.sent.map((line) => JSON.parse(line));
  const creates = (ws: FakeWebSocket) => frames(ws).filter(({ type }) => type === "session.create");
  const probe = (ws: FakeWebSocket, sessionId = "old") => frames(ws).findLast((event) =>
    event.method === "session-v2/resolve" && event.params.sessionId === sessionId &&
    event.params.allowFresh === undefined);
  const reply = (ws: FakeWebSocket, query: { requestId: string }, result: unknown) =>
    ws.message({ type: "session.v2.reply", requestId: query.requestId, result });
  async function openAndNegotiate(ws: FakeWebSocket, event = auth) {
    ws.open();
    ws.message(event);
    const initialize = frames(ws).find(({ method }) => method === "initialize");
    if (initialize) ws.message({
      type: "session.v2.reply", requestId: initialize.requestId,
      result: {
        sessionVersion, hostId: event.sessionReadHostId,
        capabilities: { methods: sessionReadMethods, maxPageFrames: 64, ordinaryInput: true, inputReceipts: true },
      },
    });
    await settle();
  }
  async function reconnect(event = auth) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp({ workSessionV2: true }));
    const first = FakeWebSocket.instances[0]!;
    await act(async () => {
      await openAndNegotiate(first);
      expect(hook.result.current.newSession({ projectId: root.projectId })).toBe(true);
      first.message({
        type: "chat.accepted", clientRequestId: creates(first)[0].clientRequestId, sessionId: "old", ...root,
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
    await act(async () => { await openAndNegotiate(next, event); });
    return { hook, next };
  }
  async function interruptReplacement(next: FakeWebSocket) {
    const originalProbe = probe(next);
    await act(async () => {
      reply(next, originalProbe, { kind: "legacy" });
      await settle();
      expect(creates(next)).toHaveLength(1);
      next.message(originalStream);
      await settle();
    });
    const restore = probe(next);
    expect(restore.requestId).not.toBe(originalProbe.requestId);
    return restore;
  }
  const currentResolve = (ws: FakeWebSocket) =>
    frames(ws).findLast(({ method, params }) => method === "session-v2/resolve" && params.sessionId === "old");
  const inputFrames = (ws: FakeWebSocket) => frames(ws).filter(({ method }) =>
    method === "session-v2/sessions/submitInput" || method?.includes("prepareAttachments"));
  async function grant(ws: FakeWebSocket, query: { requestId: string }, cwd = root.cwd, projectId = root.projectId) {
    await act(async () => {
      reply(ws, query, { kind: "v2", projectId, cwd });
      await settle();
      const output = frames(ws).findLast((frame) => frame.method === "session-v2/sessions/readOutput");
      reply(ws, output, {
        hostId, projectId, sessionId: "old", turns: [], items: [],
        journal: { status: "ok", from: "zero", next: "zero", through: "zero", earlier: false,
          complete: true, historicalGap: false },
        state: { stateVersion: 1, status: { kind: "active" } },
      });
      await settle();
    });
  }

  for (const change of ["manual reload", "authentication after denial", "authentication before resolve"] as const) {
    test(`the original draft scope survives ${change}`, async () => {
      const { hook, next } = await reconnect();
      const key = hook.result.current.workSessionRead?.draftTarget?.key;
      try {
        const restore = await interruptReplacement(next);
        expect(key).toBeDefined();
        if (change !== "authentication before resolve") {
          await act(async () => {
            reply(next, restore, { ...registeredRoute, projectId: "other", cwd: "/elsewhere" });
            await settle();
          });
          expect(hook.result.current.workSessionRead?.selection?.phase).toBe("denied");
        }
        let latest = next;
        await act(async () => {
          if (change === "manual reload") hook.result.current.reloadHistory();
          else {
            next.close();
            window.dispatchEvent(new Event("online"));
            await settle();
            latest = FakeWebSocket.instances.at(-1)!;
            await openAndNegotiate(latest);
          }
          await settle();
        });
        const retry = currentResolve(latest);
        expect(retry.params).toEqual({ hostId, sessionId: "old" });
        expect(retry.requestId).not.toBe(restore.requestId);
        await act(async () => {
          reply(latest, retry, { ...registeredRoute, cwd: "/different-root" });
          await settle();
          expect(await hook.result.current.sendChat({
            text: "original draft", attachments: [], expectedSessionId: "old", expectedDraftKey: key,
          })).toBe(false);
        });
        expect(hook.result.current.workSessionRead?.draftTarget?.key).toBe(key);
        expect(hook.result.current.workSessionRead?.selection?.phase).toBe("denied");
        expect(inputFrames(latest)).toEqual([]);
        await act(async () => { hook.result.current.reloadHistory(); await settle(); });
        await grant(latest, currentResolve(latest));
        expect(hook.result.current.workSessionRead?.draftTarget?.key).toBe(key);
        const api = hook.result.current;
        let send!: Promise<boolean>;
        await act(async () => {
          send = api.sendChat({ text: "original draft", attachments: [], expectedDraftKey: key });
          await settle();
        });
        const [submit] = inputFrames(latest);
        expect(submit.params).toMatchObject({ sessionId: "old", projectId: root.projectId,
          input: { text: "original draft" } });
        expect(inputFrames(latest)).toHaveLength(1);
        await act(async () => {
          const { input: _input, channel: _channel, ...scope } = submit.params;
          reply(latest, submit, { receipt: { ...scope, status: "accepted", turnId: "one-turn" } });
          expect(await send).toBe(true);
        });
      } finally { await hook.unmount(); }
    });
  }

  test("explicitly reopening the same ID in another project has an independent draft", async () => {
    const { hook, next } = await reconnect();
    try {
      const originalKey = hook.result.current.workSessionRead?.draftTarget?.key;
      expect(originalKey).toBeDefined();
      await grant(next, await interruptReplacement(next));
      const reopen = async (cwd: string, projectId: string) => {
        await act(async () => {
          hook.result.current.selectSession("old");
          await settle();
        });
        expect(hook.result.current.workSessionRead?.draftTarget).toBeUndefined();
        await grant(next, currentResolve(next), cwd, projectId);
        return hook.result.current.workSessionRead?.draftTarget?.key;
      };
      const otherKey = await reopen("/other-root", "other");
      expect(otherKey).toBeDefined();
      expect(otherKey).not.toBe(originalKey);
      await act(async () => {
        expect(await hook.result.current.sendChat({
          text: "old draft and model", attachments: [], expectedSessionId: "old", expectedDraftKey: originalKey,
        })).toBe(false);
      });
      expect(inputFrames(next)).toEqual([]);
      let send!: Promise<boolean>;
      await act(async () => {
        send = hook.result.current.sendChat({
          text: "new draft", attachments: [], expectedSessionId: "old", expectedDraftKey: otherKey,
        });
        await settle();
      });
      expect(inputFrames(next)).toHaveLength(1);
      const [submit] = inputFrames(next);
      expect(submit.params).toMatchObject({ sessionId: "old", projectId: "other", input: { text: "new draft" } });
      await act(async () => {
        const { input: _input, channel: _channel, ...scope } = submit.params;
        reply(next, submit, { receipt: { ...scope, status: "accepted", turnId: "other-turn" } });
        expect(await send).toBe(true);
      });
      expect(await reopen(root.cwd, root.projectId)).toBe(originalKey);
    } finally { await hook.unmount(); }
  });

  for (const point of ["ticket", "upload"] as const) {
    test(`attachment ${point} from the original scope cannot follow a same-ID reselect`, async () => {
      const { hook, next } = await reconnect();
      const putUrls: string[] = [];
      let finishUpload!: (response: Response) => void;
      const restoreFetch = defineTestProperty(window, "fetch", {
        value: (url: string) => {
          putUrls.push(url);
          return new Promise<Response>((resolve) => { finishUpload = resolve; });
        },
        writable: true,
      });
      try {
        await grant(next, await interruptReplacement(next));
        const key = hook.result.current.workSessionRead?.draftTarget?.key;
        expect(key).toBeDefined();
        const attachments = [{ clientId: "scope-image", file: new File([
          new Uint8Array(256 * 1024 + 1),
        ], "scope.png", { type: "image/png" }) }];
        let send!: Promise<boolean>;
        await act(async () => {
          send = hook.result.current.sendChat({
            text: "a draft with a ticket", attachments, expectedSessionId: "old", expectedDraftKey: key,
          });
          await settle();
        });
        const [prepare] = inputFrames(next);
        expect(prepare.params).toMatchObject({ sessionId: "old", projectId: root.projectId });
        const uploadId = "a".repeat(32);
        const putUrl = `/api/mobile/uploads/${uploadId}`;
        const ticket = [{ clientId: "scope-image", uploadId, putUrl, expiresAt: 1000 }];
        if (point === "upload") {
          await act(async () => { reply(next, prepare, ticket); await settle(); });
          expect(putUrls).toEqual([putUrl]);
        }
        await act(async () => { hook.result.current.selectSession("old"); await settle(); });
        await grant(next, currentResolve(next), "/other-root", "other");
        await act(async () => {
          if (point === "ticket") reply(next, prepare, ticket);
          else finishUpload(new Response(null, { status: 201 }));
          expect(await send).toBe(false);
        });
        expect(inputFrames(next)).toEqual([prepare]);
        expect(putUrls).toEqual(point === "ticket" ? [] : [putUrl]);
      } finally { restoreFetch(); await hook.unmount(); }
    });
  }

  test("navigation while checking an input receipt ends the old send before preparing attachments", async () => {
    const { hook, next } = await reconnect();
    try {
      await grant(next, await interruptReplacement(next));
      let send!: Promise<boolean>;
      await act(async () => {
        const app = hook.result.current;
        send = app.sendChat({
          text: "original draft", expectedSessionId: "old",
          attachments: [{ clientId: "held", file: new File([
            new Uint8Array(256 * 1024 + 1),
          ], "held.png", { type: "image/png" }) }],
        });
        app.selectSession("old");
        await settle();
      });
      await grant(next, currentResolve(next), "/other-root", "other");
      expect(await send).toBe(false);
      expect(inputFrames(next)).toEqual([]);
    } finally { await hook.unmount(); }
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
      } finally { await hook.unmount(); }
    });
  }

  for (const notification of ["sequenced stream", "worker stream", "catalog", "stream before probe"]) {
    test(`restores the registered original after ${notification} interrupts replacement`, async () => {
      const { hook, next } = await reconnect();
      const originalProbe = probe(next);
      try {
        if (notification !== "stream before probe") {
          await act(async () => { reply(next, originalProbe, { kind: "legacy" }); await settle(); });
          expect(creates(next)).toHaveLength(1);
        }
        const replacement = creates(next)[0];
        const list = frames(next).findLast((frame) => frame.type === "session.list" && frame.requestId);
        await act(async () => {
          if (notification === "worker stream")
            next.message({ method: "agent/streamEvent", params: { sessionId: "old", event: originalStream.event } });
          else if (notification === "catalog") next.message({
            type: "session.list.ok", requestId: list.requestId, activeSessionId: "old",
            sessions: [{ id: "old", cwd: root.cwd, title: "Original" }],
          });
          else next.message(originalStream);
          if (notification === "stream before probe") reply(next, originalProbe, { kind: "legacy" });
          if (replacement) next.message({
            type: "chat.accepted", clientRequestId: replacement.clientRequestId, sessionId: "late", ...root,
          });
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("old");
        expect(hook.result.current.emptySessionReplacement).toBeUndefined();
        expect(hook.result.current.workSessionRead?.selection).toMatchObject({
          sessionId: "old", phase: "loading",
        });
        expect(creates(next)).toHaveLength(replacement ? 1 : 0);
        const restore = frames(next).findLast((event) => event.method === "session-v2/resolve" &&
          event.params.sessionId === "old" && event.requestId !== originalProbe.requestId);
        expect(restore.params).toEqual({ hostId, sessionId: "old" });
        await act(async () => {
          reply(next, restore, registeredRoute);
          await settle();
        });
        const output = frames(next).findLast((frame) => frame.method === "session-v2/sessions/readOutput");
        expect(output.params.sessionId).toBe("old");
        await act(async () => {
          reply(next, output, {
            hostId, projectId: root.projectId, sessionId: "old", turns: [], items: [],
            journal: { status: "ok", from: "zero", next: "zero", through: "zero", earlier: false,
              complete: true, historicalGap: false },
            state: { stateVersion: 1, status: { kind: "active" } },
          });
          await settle();
        });
        expect(hook.result.current.workSessionRead?.selection?.phase).toBe("v2");
        expect(frames(next).filter((event) => event.type === "session.select").map((event) => event.sessionId))
          .toEqual(["old"]);
        expect(frames(next).filter((event) => event.method === "session-v2/sessions/submitInput")).toEqual([]);
      } finally { await hook.unmount(); }
    });
  }

  for (const [label, result] of [
    ["legacy directory", { kind: "legacy" }],
    ["fresh grant", { kind: "fresh", projectId: root.projectId }],
    ["different project", { ...registeredRoute, projectId: "other" }],
    ["different root", { ...registeredRoute, cwd: "/fixture/other-root" }],
    ["revoked access", undefined],
  ] as const) {
    test(`registered original recovery rejects ${label}`, async () => {
      const { hook, next } = await reconnect();
      try {
        const restore = await interruptReplacement(next);
        await act(async () => {
          if (result) reply(next, restore, result);
          else next.message({
            type: "session.v2.reply", requestId: restore.requestId,
            error: { code: -32010, message: "revoked" },
          });
          await settle();
        });
        expect(hook.result.current.workSessionRead?.selection?.phase).toBe("denied");
        expect(frames(next).filter(({ type, method }) => type === "session.select" ||
          type === "chat.send" || method === "session-v2/sessions/submitInput")).toEqual([]);
      } finally { await hook.unmount(); }
    });
  }

  for (const action of ["back", "different project", "A/B/A", "room", "new creation", "new connection"]) {
    test(`registered original recovery cannot reselect after ${action}`, async () => {
      const { hook, next } = await reconnect();
      try {
        const restore = await interruptReplacement(next);
        await act(async () => {
          const app = hook.result.current;
          if (action === "back") app.cancelPendingCreation?.();
          if (action === "different project") app.selectProject("/fixture/elsewhere");
          if (action === "A/B/A") {
            app.selectSession("other");
            app.selectSession("old");
          }
          if (action === "room") app.openCcSession("room-thread", root.cwd);
          if (action === "new creation") expect(app.newSession({ projectId: root.projectId })).toBe(true);
          if (action === "new connection") {
            next.close();
            window.dispatchEvent(new Event("online"));
            await settle();
            const latest = FakeWebSocket.instances.at(-1)!;
            expect(latest).not.toBe(next);
            await openAndNegotiate(latest);
          }
          reply(next, restore, registeredRoute);
          next.message({
            type: "chat.accepted", clientRequestId: creates(next)[0].clientRequestId, sessionId: "late", ...root,
          });
          await settle();
        });
        expect(hook.result.current.activeSessionId).not.toBe("late");
        expect(frames(next).filter(({ type, method }) => type === "session.select" ||
          method === "session-v2/sessions/readOutput" || method === "session-v2/sessions/submitInput")).toEqual([]);
      } finally { await hook.unmount(); }
    });
  }

  for (const route of ["v2", "legacy"] as const) {
    test(`checks the old grant before replacement and fences the root (${route})`, async () => {
      const { hook, next } = await reconnect();
      try {
        expect(creates(next)).toEqual([]);
        const old = probe(next);
        expect(old).toBeDefined();
        await act(async () => {
          next.message({
            type: "session.v2.reply", requestId: old.requestId,
            result: route === "v2" ? { kind: route, projectId: root.projectId, cwd: root.cwd } : { kind: route },
          });
          await settle();
        });
        if (route === "v2") {
          expect(hook.result.current.emptySessionReplacement).toBeUndefined();
          expect(creates(next)).toEqual([]);
        } else {
          const replacement = creates(next)[0];
          expect(replacement).toMatchObject({ projectId: root.projectId, rootId: root.rootId });
          await act(async () => {
            next.message({
              type: "chat.accepted", clientRequestId: replacement.clientRequestId, sessionId: "wrong",
              ...root, rootId: "other-root",
            });
            await settle();
          });
          expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
        }
        expect(hook.result.current.activeSessionId).toBe("old");
        expect(frames(next).filter(({ method, type }) =>
          method === "session-v2/sessions/submitInput" || type === "chat.send")).toEqual([]);
      } finally { await hook.unmount(); }
    });
  }

  test("a failed replacement can retry on the same root, and a later renewal uses the acknowledged new ID", async () => {
    const { hook, next } = await reconnect();
    try {
      await act(async () => {
        reply(next, probe(next), { kind: "legacy" });
        await settle();
      });
      const failed = creates(next)[0];
      await act(async () => {
        next.message({ type: "error", clientRequestId: failed.clientRequestId, message: "fixture rejects create" });
        await settle();
      });
      expect(hook.result.current.emptySessionReplacement?.status).toBe("failed");
      await act(async () => {
        hook.result.current.retryEmptySessionReplacement?.();
        await settle();
        reply(next, probe(next), { kind: "legacy" });
        await settle();
      });
      const retry = creates(next)[1];
      expect(retry.clientRequestId).not.toBe(failed.clientRequestId);
      await act(async () => {
        next.message({ type: "chat.accepted", clientRequestId: failed.clientRequestId, sessionId: "late", ...root });
        next.message({ type: "chat.accepted", clientRequestId: retry.clientRequestId, sessionId: "middle", ...root });
        await settle();
      });
      expect(hook.result.current.emptySessionReplacement).toEqual({
        fromSessionId: "old", toSessionId: "middle", status: "complete",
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
        reply(latest, probe(latest, "middle"), { kind: "legacy" });
        await settle();
        latest.message({
          type: "chat.accepted", clientRequestId: creates(latest)[0].clientRequestId, sessionId: "latest", ...root,
        });
        await settle();
      });
      expect(hook.result.current.activeSessionId).toBe("latest");
      expect(hook.result.current.emptySessionReplacement).toEqual({
        fromSessionId: "middle", toSessionId: "latest", status: "complete",
      });
      expect(FakeWebSocket.instances.flatMap(frames)
        .filter(({ method }) => method === "session-v2/sessions/submitInput")).toEqual([]);
    } finally { await hook.unmount(); }
  });

  for (const gesture of ["back", "select A/B/A", "visibility revoked"] as const) {
    test(`does not migrate on a delayed probe after ${gesture}`, async () => {
      const { hook, next } = await reconnect();
      try {
        const outstanding = probe(next);
        await act(async () => {
          if (gesture === "back") hook.result.current.cancelPendingCreation?.();
          if (gesture === "select A/B/A") {
            next.message({ type: "room.projects.ok", projects: [
              { id: "work", name: "Same project name", path: root.cwd },
              { id: "other-work", name: "Same project name", path: "/fixture/other" },
            ] });
            hook.result.current.selectSession("old");
            hook.result.current.selectProject("/fixture/other");
            hook.result.current.selectSession("other");
            hook.result.current.selectProject(root.cwd);
            hook.result.current.selectSession("old");
          }
          if (gesture === "visibility revoked")
            next.message({ type: "session.v2.reply", requestId: outstanding.requestId, error: { code: -32010, message: "revoked" } });
          else reply(next, outstanding, { kind: "legacy" });
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("old");
        expect(hook.result.current.emptySessionReplacement?.status).toBe(gesture === "visibility revoked" ? "failed" : undefined);
        expect(creates(next)).toEqual([]);
      } finally { await hook.unmount(); }
    });
  }
});

describe("useRemoteApp project V2 session creation", () => {
  test("permission edits while creation awaits acceptance target only the new session and resist the initial echo", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok" });
      await flushMicrotasks();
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
      const restoreFetch = defineTestProperty(window, "fetch", {
        value: async () => {
          throw new Error("no network expected");
        },
        writable: true,
      });
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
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
          cwd: null,
        });
        await flushMicrotasks();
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
      const message = sent().findLast((event) => event.type === "chat.send");
      expect(message).toMatchObject({ sessionId: "new-canonical", permissionMode: "default" });
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          sessionId: "new-canonical",
          clientMessageId: message.clientMessageId,
        });
        await flushMicrotasks();
      });
      expect(await accepted).toBe(true);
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
      expect(hook.result.current.approvals).toEqual([]);
      const next = FakeWebSocket.instances.at(-1)!;
      expect(next).not.toBe(first);
      await act(async () => {
        next.open();
        next.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        next.message(question);
        await flushMicrotasks();
      });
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
      expect(expiryTimers).toHaveLength(1);
      // Fire the actual scheduled expiry at the worker deadline. A 40ms
      // timeout followed by a 60ms sleep raced the loaded CI event loop.
      clock.mockReturnValue(expiresAt);
      await act(async () => {
        clearTimeout(expiryTimers[0]!.handle);
        expiryTimers[0]!.fire();
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
      expect(
        ws.sent.map((line) => JSON.parse(line)).some((event) => event.type === "approval.respond"),
      ).toBe(false);
    } finally {
      for (const timer of expiryTimers) clearTimeout(timer.handle);
      restoreSet();
      clock.mockRestore();
      await hook.unmount();
    }
  });

  for (const source of ["raw", "stream", "snapshot"] as const) {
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
        if (source === "raw") {
          ws.message({ method: "agent/streamEvent", params: { sessionId: "s1", event } });
        } else if (source === "stream") {
          ws.message({ type: "session.stream", sessionId: "s1", seq: 1, event });
        } else {
          ws.message({
            type: "session.snapshot",
            sessionId: "s1",
            nextSeq: 2,
            entries: [{ seq: 1, event }],
          });
        }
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
      ws.message({
        type: "session.list.ok",
        activeSessionId: "s1",
        sessions: [
          { id: "s1", title: "Current", cwd: "/repo", updatedAt: 1, origin: "desktop" },
          { id: "s2", title: "Pending approval", cwd: "/repo", updatedAt: 2, origin: "desktop" },
        ],
      });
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
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.selectSession("s1");
        ws.message(approvalLine);
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.respondApproval("write-1", "approve");
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals).toEqual([]);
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
      expect(resync).toContainEqual(
        expect.objectContaining({ type: "session.sync", sessionId: "s1" }),
      );

      // Main replays the request because Core still holds it.
      await act(async () => {
        ws.message(approvalLine);
        await flushMicrotasks();
      });
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["write-1"]);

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

  test("subscribes after opening, applies snapshot+seq catchup, and unsubscribes on leave", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;

    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      ws.message({
        type: "room.projects.ok",
        projects: [{ path: "/repo", name: "repo" }],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("/repo");
      hook.result.current.openCcSession("thread-1", "/repo", "default");
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "ccRoom.opened",
        roomId: "room-1",
        sessionId: "thread-1",
        status: "running",
      });
      await flushMicrotasks();
    });

    const sentAfterOpen = ws.sent.map((payload) => JSON.parse(payload));
    expect(sentAfterOpen).toContainEqual({
      type: "ccRoom.subscribeTranscript",
      roomId: "room-1",
      cwd: "/repo",
      sessionId: "thread-1",
      limit: 150,
      kind: "claude-code",
    });

    await act(async () => {
      ws.message({
        type: "ccRoom.transcriptSubscribed",
        roomId: "room-1",
        sessionId: "thread-1",
        active: true,
        messages: [{ role: "user", text: "initial" }],
        hasMore: false,
        totalCount: 1,
        roomCursor: 5,
      });
      await flushMicrotasks();
    });
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: "room.history",
      roomId: "room-1",
      sinceSeq: 5,
      page: true,
      requestId: "room-history:1",
      limit: 200,
    });

    await act(async () => {
      ws.message({
        type: "room.history.ok",
        roomId: "room-1",
        messages: [{ seq: 6, from: "agent", type: "text", text: "streamed on phone" }],
        latestSeq: 6,
        requestId: "room-history:1",
        page: { snapshotId: "snapshot", throughSeq: 7, complete: false, nextCursor: "next-page" },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.chat.items).not.toMatchObject([{ text: "streamed on phone" }]);
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: "room.history",
      roomId: "room-1",
      page: true,
      cursor: "next-page",
      limit: 200,
      requestId: "room-history:1",
    });
    await act(async () => {
      ws.message({
        type: "room.message",
        roomId: "room-1",
        msg: { seq: 8, from: "agent", type: "text", text: "buffered live" },
      });
      ws.message({
        type: "room.history.ok",
        roomId: "room-1",
        requestId: "stale-request",
        messages: [{ seq: 7, from: "agent", type: "text", text: "stale must not apply" }],
        latestSeq: 7,
        page: { snapshotId: "snapshot", throughSeq: 7, complete: true },
      });
      ws.message({
        type: "room.history.ok",
        roomId: "room-1",
        requestId: "room-history:1",
        messages: [{ seq: 7, from: "agent", type: "text", text: "second page" }],
        latestSeq: 7,
        page: { snapshotId: "snapshot", throughSeq: 7, complete: true },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.chat.items).toMatchObject([
      { kind: "user", text: "initial" },
      { kind: "assistant", text: "streamed on phone", done: true },
      { kind: "assistant", text: "second page", done: true },
      { kind: "assistant", text: "buffered live", done: true },
    ]);

    await act(async () => {
      hook.result.current.leaveRoom();
      await flushMicrotasks();
    });
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: "ccRoom.unsubscribeTranscript",
      roomId: "room-1",
    });

    await hook.unmount();
  });

  for (const failure of ["recovery", "overflow"] as const)
    test(`a ${failure} barrier cannot be bypassed by an in-flight final Room page`, async () => {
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
          hook.result.current.openCcSession("thread-1", "/repo", "default");
          await flushMicrotasks();
        });
        await act(async () => {
          ws.message({
            type: "ccRoom.opened",
            roomId: "room-1",
            sessionId: "thread-1",
            status: "running",
          });
          ws.message({
            type: "ccRoom.transcriptSubscribed",
            roomId: "room-1",
            sessionId: "thread-1",
            active: true,
            messages: [{ role: "user", text: "visible-before-barrier" }],
            hasMore: false,
            totalCount: 1,
            roomCursor: 5,
          });
          await flushMicrotasks();
        });
        await act(async () => {
          ws.message({
            type: "room.error",
            roomId: "room-1",
            requestId: "stale",
            message: "stale-error-must-not-apply",
          });
          ws.message({
            type: "room.history.ok",
            roomId: "room-1",
            requestId: "room-history:1",
            messages: [{ seq: 6, from: "agent", type: "text", text: "pending-first-page" }],
            latestSeq: 7,
            page: { snapshotId: "frozen", throughSeq: 7, complete: false, nextCursor: "next" },
          });
          if (failure === "recovery")
            ws.message({
              type: "room.recovery",
              roomId: "room-1",
              message: "prefix rewrite requires recovery",
            });
          else
            for (let n = 0; n <= 10000; n++)
              ws.message({
                type: "room.message",
                roomId: "room-1",
                msg: { seq: n + 8, from: "agent", type: "text", text: "pending-live" },
              });
          ws.message({
            type: "room.history.ok",
            roomId: "room-1",
            requestId: "room-history:1",
            messages: [{ seq: 7, from: "agent", type: "text", text: "must-not-commit-final-page" }],
            latestSeq: 7,
            page: { snapshotId: "frozen", throughSeq: 7, complete: true },
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.chat.items).toMatchObject([
          { kind: "user", text: "visible-before-barrier" },
        ]);
        expect(hook.result.current.chat.items).toHaveLength(1);
        expect(hook.result.current.loading.roomHistory).toBe(false);
        expect(hook.result.current.notice).not.toContain("stale-error");
        expect(hook.result.current.notice).toContain(
          failure === "recovery" ? "requires recovery" : "积压的消息过多",
        );
        const before = [...ws.sent];
        await act(async () => saveUILanguage("en"));
        expect(hook.result.current.notice).toContain(
          failure === "recovery" ? "requires recovery" : "exceeds its limit",
        );
        expect(ws.sent).toEqual(before);
      } finally {
        await hook.unmount();
      }
    });

  test("opening a second CC room unsubscribes the previous transcript before replacing its ref", async () => {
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
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.openCcSession("thread-A", "/repo", "default");
        ws.message({
          type: "ccRoom.opened",
          roomId: "room-A",
          sessionId: "thread-A",
          status: "running",
        });
        await flushMicrotasks();
        hook.result.current.openCcSession("thread-B", "/repo", "default");
        ws.message({
          type: "ccRoom.opened",
          roomId: "room-B",
          sessionId: "thread-B",
          status: "running",
        });
        await flushMicrotasks();
      });
      const events = ws.sent.map((payload) => JSON.parse(payload));
      const unsubscribe = events.findIndex(
        (event) => event.type === "ccRoom.unsubscribeTranscript" && event.roomId === "room-A",
      );
      const subscribe = events.findIndex(
        (event) => event.type === "ccRoom.subscribeTranscript" && event.roomId === "room-B",
      );
      expect(unsubscribe).toBeGreaterThanOrEqual(0);
      expect(subscribe).toBeGreaterThan(unsubscribe);
    } finally {
      await hook.unmount();
    }
  });

  test("re-subscribes the active transcript after the phone socket reconnects", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const firstSocket = FakeWebSocket.instances[0]!;

    await act(async () => {
      firstSocket.open();
      firstSocket.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      firstSocket.message({
        type: "room.projects.ok",
        projects: [{ path: "/repo", name: "repo" }],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("/repo");
      hook.result.current.openCcSession("thread-1", "/repo", "default");
      await flushMicrotasks();
    });
    await act(async () => {
      firstSocket.message({
        type: "ccRoom.opened",
        roomId: "room-1",
        sessionId: "thread-1",
        status: "running",
      });
      await flushMicrotasks();
    });
    await act(async () => {
      firstSocket.message({
        type: "ccRoom.transcriptSubscribed",
        roomId: "room-1",
        sessionId: "thread-1",
        active: true,
        messages: [],
        hasMore: false,
        totalCount: 0,
        roomCursor: 5,
      });
      await flushMicrotasks();
    });

    await act(async () => {
      firstSocket.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const reconnectedSocket = FakeWebSocket.instances[1]!;
    expect(reconnectedSocket).toBeDefined();

    await act(async () => {
      reconnectedSocket.open();
      reconnectedSocket.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });

    expect(reconnectedSocket.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: "ccRoom.subscribeTranscript",
      roomId: "room-1",
      cwd: "/repo",
      sessionId: "thread-1",
      limit: 150,
      kind: "claude-code",
    });

    await hook.unmount();
  });

  test("reconnect keeps the open room cwd after selecting another project", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const firstSocket = FakeWebSocket.instances[0]!;

    await act(async () => {
      firstSocket.open();
      firstSocket.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      firstSocket.message({
        type: "room.projects.ok",
        projects: [
          { path: "/repo-a", name: "repo-a" },
          { path: "/repo-b", name: "repo-b" },
        ],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("/repo-a");
      hook.result.current.openCcSession("thread-a", "/repo-a", "default");
      await flushMicrotasks();
    });
    await act(async () => {
      firstSocket.message({
        type: "ccRoom.opened",
        roomId: "room-a",
        sessionId: "thread-a",
        status: "running",
      });
      firstSocket.message({
        type: "ccRoom.transcriptSubscribed",
        roomId: "room-a",
        sessionId: "thread-a",
        active: true,
        messages: [],
        hasMore: false,
        totalCount: 0,
        roomCursor: 1,
      });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("/repo-b");
      await flushMicrotasks();
    });

    await act(async () => {
      firstSocket.close();
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const reconnectedSocket = FakeWebSocket.instances[1]!;
    await act(async () => {
      reconnectedSocket.open();
      reconnectedSocket.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });

    const transcriptSubscriptions = reconnectedSocket.sent
      .map((payload) => JSON.parse(payload))
      .filter((event) => event.type === "ccRoom.subscribeTranscript");
    expect(transcriptSubscriptions).toEqual([
      {
        type: "ccRoom.subscribeTranscript",
        roomId: "room-a",
        cwd: "/repo-a",
        sessionId: "thread-a",
        limit: 150,
        kind: "claude-code",
      },
    ]);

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
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    let accepted!: Promise<boolean>;
    await act(async () => {
      accepted = hook.result.current.sendChat({ text: "old task", attachments: [] });
      await flushMicrotasks();
    });
    const sent = ws.sent
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "chat.send");
    expect(sent?.clientMessageId).toBeString();
    await act(async () => {
      hook.result.current.selectSession("new-selection");
      await flushMicrotasks();
    });
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        sessionId: "old-session",
        clientMessageId: sent.clientMessageId,
        cwd: "/old",
      });
      await flushMicrotasks();
    });
    expect(await accepted).toBe(true);
    expect(hook.result.current.activeSessionId).toBe("new-selection");
    expect(hook.result.current.chat.items).toHaveLength(0);
    await hook.unmount();
    restoreFetch();
  });
});

describe("ordinary v2 selection during session creation", () => {
  const hostId = "00000000-0000-4000-8000-000000000001";
  const projectId = "fixture-project";
  const projectRoot = { projectId, rootId: "fixture-root", cwd: "/fixture" };
  const secondaryRoot = { projectId, rootId: "secondary-root", cwd: "/fixture/secondary" };
  const resolveMethod = "session-v2/resolve";
  const submitMethod = "session-v2/sessions/submitInput";
  const isLegacySelection = (event: { type: string }) =>
    event.type === "session.select" || event.type === "session.recovery.cancel";

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  async function connect(readHost = hostId) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp({ workSessionV2: true }));
    const ws = FakeWebSocket.instances[0]!;
    const events = () => ws.sent.map((line) => JSON.parse(line));
    const requests = (method: string) => events().filter((event) => event.method === method);
    const reply = (request: { requestId: string }, result: unknown) =>
      ws.message({ type: "session.v2.reply", requestId: request.requestId, result });
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: readHost,
        workAttachmentUploads: 1,
      });
      if (readHost !== hostId) return;
      await settle();
      reply(requests("initialize")[0], {
        sessionVersion, hostId,
        capabilities: { methods: sessionReadMethods, maxPageFrames: 64, ordinaryInput: true, inputReceipts: true },
      });
      await settle();
      reply(requests("session-v2/projects/list")[0], { hostId, projects: [{ projectId, name: "Fixture" }] });
      await settle();
      reply(requests("session-v2/sessions/list")[0], { hostId, projectId, directoryVersion: 1, sessions: [] });
    });
    const select = async (id: string) => {
      await act(async () => {
        expect(hook.result.current.selectSession(id)).toBe(true);
        await settle();
      });
      const request = requests(resolveMethod).at(-1);
      expect(request.params.sessionId).toBe(id);
      return request;
    };
    return { hook, ws, events, requests, reply, select };
  }

  const targetWrites = (event: { type: string; method?: string }) =>
    isLegacySelection(event) || event.type === "permission.setMode" || event.type === "chat.send" ||
    event.type === "attachment.upload.begin" || event.method === submitMethod ||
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
          reply(requests(resolveMethod)[0], { kind: "fresh", projectId });
          await settle();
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
      } finally {
        await hook.unmount();
        setRuntimeUILanguage(undefined);
      }
    });
  }

  for (const [label, target, fields, readHost] of [
    ["missing project", { projectId }, { ...projectRoot, projectId: undefined }, hostId],
    ["missing root", { projectId }, { ...projectRoot, rootId: undefined }, hostId],
    ["missing cwd", { projectId }, { ...projectRoot, cwd: undefined }, hostId],
    ["wrong project", { projectId }, { ...projectRoot, projectId: "other" }, hostId],
    ["wrong requested root", { projectId, rootId: secondaryRoot.rootId }, projectRoot, hostId],
    ["root on unassigned work", { projectId: null }, { projectId: null, cwd: null, rootId: "other" }, hostId],
    ["cwd on unassigned work", { projectId: null }, { projectId: null, cwd: "/other" }, hostId],
    ["missing Host identity", { projectId }, projectRoot, ""],
  ] as const) {
    test(`initial confirmation rejects ${label} before binding and ends the waiting send`, async () => {
      const { hook, ws, events, requests, reply } = await connect(readHost);
      const readImage = spyOn({ bytes: async () => new ArrayBuffer(500_000) }, "bytes");
      const put = spyOn({
        fetch: async (..._args: Parameters<typeof fetch>) => new Response(null, { status: 200 }),
      }, "fetch");
      const restoreFetch = defineTestProperty(window, "fetch", { value: put, writable: true });
      const rejected = spyOn({ notice: (_reason: string) => {} }, "notice");
      const send = spyOn({
        input: (input: Parameters<ReturnType<typeof useRemoteApp>["sendChat"]>[0]) =>
          hook.result.current.sendChat({ ...input, onRejected: rejected }),
      }, "input");
      const draft = new MobileMessageDraft();
      const text = "Keep this original draft";
      const model = { kind: "external" as const, id: "fixture-model", label: "Fixture" };
      const attachment = {
        clientId: "picture",
        previewUri: "blob:fixture-preview",
        file: {
          kind: "native-image" as const, name: "same.png", type: "image/png" as const,
          size: 500_000, arrayBuffer: readImage,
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
          ws.message({ type: "chat.accepted", clientRequestId: request.clientRequestId, sessionId, ...metadata });
        await act(async () => {
          confirm(first, "invalid", fields);
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBeUndefined();
        expect(hook.result.current.workSessionRead.draftTarget).toBeUndefined();
        expect(hook.result.current.workSessionRead.selection).toBeUndefined();
        expect(hook.result.current.sessionCreationFailures).toBe(failures + 1);
        expect(hook.result.current.notice).toContain("请重试创建");
        expect(requests(resolveMethod)).toEqual([]);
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
        const confirmed = target.projectId === null
          ? { projectId: null, cwd: null }
          : "rootId" in target ? secondaryRoot : projectRoot;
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
          expect(requests(resolveMethod)).toEqual([]);
        });
        expect(hook.result.current.activeSessionId).toBeUndefined();
        expect(hook.result.current.workSessionRead.draftTarget).toBeUndefined();
        await act(async () => {
          confirm(retry, "correct", confirmed);
          await settle();
          const [resolve] = requests(resolveMethod);
          expect(resolve.params).toMatchObject({ hostId, sessionId: "correct", allowFresh: true });
          reply(resolve, { kind: "fresh", projectId: scopeProject });
          confirm(retry, "duplicate", confirmed);
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("correct");
        const draftTarget = hook.result.current.workSessionRead.draftTarget;
        expect(draftTarget).toMatchObject({
          sessionId: "correct", projectId: confirmed.projectId, cwd: confirmed.cwd ?? undefined,
        });
        expect(hook.result.current.workSessionRead.selection).toMatchObject({
          sessionId: "correct", phase: "v2", fresh: true,
        });
        expect(hook.result.current.sessionCreationFailures).toBe(failures + 1);
        expect(requests(resolveMethod)).toHaveLength(1);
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
          manual = draft.send(send, "correct", refreshDraft, undefined, "session", draftTarget?.key);
          await settle();
          const writes = events().slice(start).filter(targetWrites);
          expect(writes).toHaveLength(1);
          const [prepare] = writes;
          expect(prepare.method).toBe(mobilePrepareInputAttachments);
          expect(prepare.params).toMatchObject({
            hostId, projectId: scopeProject, sessionId: "correct", modelKey: model.id,
            uploads: [{ clientId: "picture", name: "same.png", mime: "image/png", size: 500_000 }],
          });
          reply(prepare, [{
            clientId: "picture", uploadId, putUrl: `/api/mobile/uploads/${uploadId}`,
            expiresAt: Date.now() + 10_000,
          }]);
          await settle();
        });
        expect(put).toHaveBeenCalledTimes(1);
        expect(put.mock.calls[0]?.[1]).toMatchObject({ method: "PUT" });
        expect(readImage).toHaveBeenCalledTimes(1);
        expect(requests(submitMethod)).toHaveLength(1);
        const submit = requests(submitMethod)[0];
        const { input, channel, ...scope } = submit.params;
        expect({ ...scope, channel }).toMatchObject({
          hostId, projectId: scopeProject, sessionId: "correct", channel: "mobile",
        });
        expect(input).toMatchObject({
          text, modelKey: model.id, attachments: [{ uploadId }],
        });
        await act(async () => {
          reply(submit, { receipt: { ...scope, status: "accepted", turnId: "fixture-turn" } });
          expect(await send.mock.results[1]?.value).toBe(true);
          await manual;
        });
        expect(draft.empty).toBe(true);
        expect(draft.model).toBe(model);
        expect(send).toHaveBeenCalledTimes(2);
        expect(requests(submitMethod)).toHaveLength(1);
      } finally {
        await hook.unmount();
        restoreFetch();
      }
    });
  }

  test("a valid initial confirmation pins the target before a foreign route can authorize the waiting text", async () => {
    const { hook, ws, events, requests, reply } = await connect();
    try {
      let waiting!: Promise<boolean>;
      await act(async () => {
        expect(hook.result.current.newSession({ projectId, rootId: projectRoot.rootId })).toBe(true);
        waiting = hook.result.current.sendChat({ text: "Keep this text", attachments: [] });
        const create = events().find((event) => event.type === "session.create");
        ws.message({
          type: "chat.accepted", clientRequestId: create.clientRequestId, sessionId: "assigned", ...projectRoot,
        });
        await settle();
        expect(hook.result.current.workSessionRead.draftTarget).toMatchObject({ sessionId: "assigned", projectId });
        reply(requests(resolveMethod)[0], { kind: "v2", projectId: "other", cwd: "/other" });
        await settle();
        expect(await waiting).toBe(false);
      });
      expect(hook.result.current.workSessionRead.selection).toMatchObject({ sessionId: "assigned", phase: "denied" });
      expect(hook.result.current.workSessionRead.draftTarget).toMatchObject({
        sessionId: "assigned", projectId, cwd: projectRoot.cwd,
      });
      expect(events().filter(targetWrites)).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  for (const [target, fields, scopeProject] of [
    [{ projectId }, projectRoot, projectId],
    [{ projectId, rootId: secondaryRoot.rootId }, secondaryRoot, projectId],
    [{ projectId: null }, { projectId: null, cwd: null }, unassignedSessionProject],
  ] as const) {
    const root = target.projectId === null ? "unassigned" : "rootId" in target ? "specified root" : "primary root";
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
          confirm = () => ws.message({
            type: "chat.accepted", clientRequestId: create.clientRequestId, sessionId: "assigned", ...fields,
          });
          confirm();
          confirm();
          await settle();
          expect(requests(resolveMethod)).toHaveLength(1);
          reply(requests(resolveMethod)[0], { kind: "fresh", projectId: scopeProject });
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("assigned");
        expect(hook.result.current.workSessionRead.draftTarget).toMatchObject({
          sessionId: "assigned", projectId: target.projectId, cwd: fields.cwd ?? undefined,
        });
        const writes = events().filter(targetWrites);
        expect(writes).toHaveLength(1);
        const [submit] = writes;
        expect(submit.method).toBe(submitMethod);
        const { input, channel, ...scope } = submit.params;
        expect({ ...scope, channel }).toMatchObject({ hostId, projectId: scopeProject, sessionId: "assigned", channel: "mobile" });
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

  test("an existing legacy session remains read-only and offers to create a new session", async () => {
    const { hook, events, requests, reply, select } = await connect();
    try {
      const old = await select("legacy");
      await act(async () => {
        reply(old, { kind: "legacy" });
        await settle();
        expect(await hook.result.current.sendChat({ text: "keep editable", attachments: [] }))
          .toBe(false);
      });
      expect(hook.result.current.activeSessionId).toBe("legacy");
      expect(hook.result.current.workSessionRead.selection).toMatchObject({
        sessionId: "legacy", phase: "legacy",
      });
      expect(hook.result.current.notice).toContain("此旧会话仅供查看。请新建会话继续发送。");
      const before = events();
      await act(async () => saveUILanguage("en"));
      expect(hook.result.current.notice).toBe(
        "This older session is read-only. Start a new session to send messages.",
      );
      expect(events()).toEqual(before);
      expect(requests(submitMethod)).toEqual([]);
      expect(events().filter((event) => event.type === "chat.send")).toEqual([]);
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
        ws.message({ type: "auth.failed", message: "revoked" });
        await settle();
      });
      const create = events().find((event) => event.type === "session.create");
      await act(async () => {
        ws.message({
          type: "chat.accepted", clientRequestId: create.clientRequestId, sessionId: "late", ...projectRoot,
        });
        expect(await waiting).toBe(false);
      });
      expect(hook.result.current.status).toBe("unpaired");
      expect(hook.result.current.activeSessionId).toBeUndefined();
      expect(hook.result.current.workSessionRead.draftTarget).toBeUndefined();
      expect(requests(resolveMethod)).toEqual([]);
      expect(events().filter(targetWrites)).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  for (const oldFirst of [true, false]) {
    for (const oldKind of ["legacy", "v2"]) {
      test(`the draft submits only to the created ID when the ${oldKind} read returns ${oldFirst ? "first" : "last"}`, async () => {
        const { hook, ws, events, requests, reply, select } = await connect();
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
          const create = events().slice(start).filter((event) => event.type === "session.create");
          expect(create).toHaveLength(1);
          const releaseOld = () => reply(old, oldKind === "legacy" ? { kind: "legacy" } : { kind: "v2", projectId });
          const releaseCreation = () => ws.message({
            type: "chat.accepted", clientRequestId: create[0].clientRequestId, sessionId: "new", ...projectRoot,
          });
          await act(async () => {
            ws.message({ type: "chat.accepted", sessionId: "uncorrelated" });
            ws.message({ type: "chat.accepted", clientRequestId: create[0].clientRequestId });
            await settle();
          });
          expect(hook.result.current.activeSessionId).toBeUndefined();
          if (oldFirst) await act(async () => { releaseOld(); await settle(); });
          expect(requests(submitMethod)).toHaveLength(0);
          expect(events().slice(start).filter(isLegacySelection)).toEqual([]);
          await act(async () => {
            releaseCreation();
            await settle();
            const fresh = requests(resolveMethod).at(-1);
            expect(fresh.params.sessionId).toBe("new");
            reply(fresh, { kind: "fresh", projectId });
            if (!oldFirst) releaseOld();
            await settle();
          });
          expect(requests(submitMethod)).toHaveLength(1);
          const submit = requests(submitMethod)[0];
          const { input, channel, ...scope } = submit.params;
          expect({ ...scope, channel }).toMatchObject({ hostId, sessionId: "new", projectId, channel: "mobile" });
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
    const { hook, ws, events, requests, reply, select } = await connect();
    try {
      const old = await select("old");
      const send = ws.send.bind(ws);
      const failCreate = () => {
        ws.send = (frame) => {
          if (JSON.parse(frame).type === "session.create") throw new Error("socket closed during send");
          send(frame);
        };
      };
      await act(async () => {
        failCreate();
        expect(hook.result.current.newSession({ projectId })).toBe(false);
        reply(old, { kind: "legacy" });
        await settle();
      });
      expect(hook.result.current.activeSessionId).toBe("old");
      expect(events().filter((event) => event.type === "session.select").map((event) => event.sessionId)).toEqual(["old"]);
      await act(async () => {
        ws.send = send;
        expect(hook.result.current.newSession({ projectId })).toBe(true);
        failCreate();
        expect(hook.result.current.newSession({ projectId: "another-project" })).toBe(false);
        const create = events().find((event) => event.type === "session.create");
        ws.message({ type: "chat.accepted", clientRequestId: create.clientRequestId, sessionId: "new", ...projectRoot });
        await settle();
        reply(requests(resolveMethod).at(-1), { kind: "fresh", projectId });
        await settle();
      });
      expect(hook.result.current.activeSessionId).toBe("new");
    } finally {
      await hook.unmount();
    }
  });

  test("A/B/A reselect accepts only the newest read even though the ID is the same", async () => {
    const { hook, events, reply, select } = await connect();
    try {
      const firstA = await select("session-a");
      const b = await select("session-b");
      const lastA = await select("session-a");
      await act(async () => {
        reply(firstA, { kind: "legacy" });
        reply(b, { kind: "legacy" });
        await settle();
      });
      expect(events().filter(isLegacySelection)).toEqual([]);
      await act(async () => {
        reply(lastA, { kind: "legacy" });
        await settle();
      });
      expect(events().filter(isLegacySelection).map((event) => event.sessionId)).toEqual(["session-a"]);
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
      const hook = await renderHook(() => useRemoteApp({ workSessionV2: true }));
      const old = FakeWebSocket.instances[0]!;
      const auth = { type: "auth.ok", device: { id: "fixture", name: "Local" }, sessionReadHostId: hostId, capabilities: { turnQueue: 1 } };
      const frames = (socket: FakeWebSocket) => socket.sent.map((line) => JSON.parse(line));
      const writes = () => FakeWebSocket.instances.flatMap(frames)
        .filter((event) => event.method === submitMethod || event.type === "chat.send");
      const draft = { text: "retained on renewal", attachments: [] };
      const queue = (epoch: string) => ({
        type: "queue.state", target: { kind: "room", roomId: "queued-room" },
        epoch, revision: 1, entries: [],
      });
      try {
        await act(async () => { old.open(); old.message(auth); await settle(); });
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
        await act(async () => { renew!(); await settle(); });
        const next = FakeWebSocket.instances[1]!;
        const oldCallback = old.onmessage!;
        const late = { type: "chat.accepted", clientRequestId: first.clientRequestId, sessionId: "expired", ...projectRoot };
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
          const initialize = frames(next).find((event) => event.method === "initialize");
          expect(initialize).toBeDefined();
          next.message({
            type: "session.v2.reply", requestId: initialize.requestId,
            result: {
              sessionVersion, hostId,
              capabilities: { methods: sessionReadMethods, maxPageFrames: 64, ordinaryInput: true, inputReceipts: true },
            },
          });
          await settle();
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
        console.log("SWAP_RETRY", JSON.stringify({ delivery, retry, draft: draft.text, writes: writes().length }));
        expect(retry).toBe(true);
        const second = frames(next).find((event) => event.type === "session.create");
        expect(second.clientRequestId).not.toBe(first.clientRequestId);
        await act(async () => {
          creationTimers[0]!(); // A callback queued before its timer was cleared.
          next.message(late);
          next.message({ type: "error", clientRequestId: first.clientRequestId, message: "expired" });
          next.message({ type: "chat.accepted", sessionId: "unassociated" });
          next.message({ ...late, clientRequestId: second.clientRequestId, sessionId: "replacement" });
          next.message({ type: "chat.accepted", sessionId: "unassociated" });
          await settle();
        });
        expect(hook.result.current.activeSessionId).toBe("replacement");
        expect(writes()).toEqual([]);
        await act(async () => {
          const resolve = frames(next).findLast((event) => event.method === resolveMethod);
          expect(resolve.params.sessionId).toBe("replacement");
          next.message({
            type: "session.v2.reply", requestId: resolve.requestId,
            result: { kind: "fresh", projectId },
          });
          await settle();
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
            type: "session.v2.reply", requestId: request.requestId,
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
      const { hook, ws, events, requests, reply, select } = await connect();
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
          reply(old, { kind: "legacy" });
          ws.message({ type: "chat.accepted", clientRequestId: first.clientRequestId, sessionId: "late" });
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
              type: "chat.accepted", clientRequestId: second.clientRequestId, sessionId: "newest",
              projectId: "other-project", rootId: "other-root", cwd: "/other",
            });
            await settle();
            reply(requests(resolveMethod).at(-1), { kind: "fresh", projectId: "other-project" });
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
      ws.message({ type: "session.list.ok", activeSessionId: "late-created", sessions: [] });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeSessionId).toBe("chosen");
    expect(hook.result.current.chat.items).toHaveLength(0);
    await hook.unmount();
  });

  test("two creations only bind the newest correlated acknowledgement; legacy acknowledgement remains compatible", async () => {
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
    await act(async () => {
      hook.result.current.newSession({ projectId: null });
      await flushMicrotasks();
    });
    const requests = ws.sent
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "session.create");
    expect(requests[0].clientRequestId).not.toBe(requests[1].clientRequestId);
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        clientRequestId: requests[1].clientRequestId,
        sessionId: "newest",
      });
      ws.message({
        type: "chat.accepted",
        clientRequestId: requests[0].clientRequestId,
        sessionId: "older",
      });
      ws.message({ type: "session.list.ok", activeSessionId: "older", sessions: [] });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeSessionId).toBe("newest");
    await act(async () => {
      hook.result.current.newSession();
      ws.message({ type: "chat.accepted", sessionId: "legacy" });
      await flushMicrotasks();
    });
    expect(hook.result.current.activeSessionId).toBe("legacy");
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
  const picker = () => (hook.result.current.controller.modelSelector as any).props;
  try {
    await act(async () => {
      first.open();
      first.message({ type: "auth.ok", capabilities: { outputJournal: 1 } });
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
      await flushMicrotasks();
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
    await act(async () => {
      next.open();
      next.message({ type: "auth.ok", capabilities: { outputJournal: 1 } });
      await flushMicrotasks();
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
      await flushMicrotasks();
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
      await flushMicrotasks();
    });
    expect(hook.result.current.controller.activeId).toBe("empty-new");
    expect(hook.result.current.controller.draft).toBe("keep this unsent task plus new typing");
    expect(hook.result.current.controller.files.map((file) => file.name)).toEqual(["kept.png"]);
    expect(picker().value).toBe("codex/fixture");
    expect(hook.result.current.app.permissionMode).toBe("default");
    expect(hook.result.current.controller.loading).toBe(false);
    expect(
      sent().some((event) =>
        ["chat.send", "attachment.upload.begin", "session.select"].includes(event.type),
      ),
    ).toBe(false);
  } finally {
    await hook.unmount();
  }
});

test("the actual Desktop hook/controller pair keeps drafts through create and send acceptance on one socket", async () => {
  setupBrowser();
  const restoreFetch = defineTestProperty(window, "fetch", {
    value: async () => {
      throw new Error("no image requests expected");
    },
    writable: true,
  });
  const onAuthLost = () => {};
  const hook = await renderHook(() => useDesktopController(useRemoteApp(), undefined, onAuthLost));
  const ws = FakeWebSocket.instances[0]!;
  await act(async () => {
    ws.open();
    ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
    await flushMicrotasks();
  });
  await act(async () => {
    hook.result.current.newSession();
    await flushMicrotasks();
  });
  const creation = ws.sent
    .map((line) => JSON.parse(line))
    .find((event) => event.type === "session.create");
  await act(async () => {
    hook.result.current.setDraft("typed before session exists");
  });
  await act(async () => {
    ws.message({
      type: "chat.accepted",
      clientRequestId: creation.clientRequestId,
      sessionId: "mobile-durable",
      cwd: null,
    });
    await flushMicrotasks();
  });
  expect(hook.result.current.activeId).toBe("mobile-durable");
  expect(hook.result.current.draft).toBe("typed before session exists");
  await act(async () => {
    hook.result.current.send();
    await flushMicrotasks();
  });
  const message = ws.sent
    .map((line) => JSON.parse(line))
    .find((event) => event.type === "chat.send");
  expect(message.sessionId).toBe("mobile-durable");
  await act(async () => {
    hook.result.current.setDraft("next draft while accepting");
  });
  await act(async () => {
    ws.message({
      type: "chat.accepted",
      clientMessageId: message.clientMessageId,
      sessionId: "mobile-durable",
      cwd: null,
    });
    await flushMicrotasks();
  });
  expect(hook.result.current.draft).toBe("next draft while accepting");
  expect(hook.result.current.chat.items.filter((item) => item.kind === "user")).toHaveLength(1);
  expect(FakeWebSocket.instances).toHaveLength(1);
  await hook.unmount();
  restoreFetch();
});

for (const outcome of ["uncertain", "legacy-timeout", "rejected"] as const) {
  test(`Desktop retries ${outcome} admission with the appropriate intent identity`, async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("no image requests expected");
      },
      writable: true,
    });
    const hook = await renderHook(() => useDesktopController(useRemoteApp(), undefined, () => {}));
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.newSession();
        await flushMicrotasks();
      });
      const creation = ws.sent
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "session.create");
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientRequestId: creation.clientRequestId,
          sessionId: "slow-session",
          cwd: null,
        });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.setDraft("perform operation once");
        hook.result.current.addFiles([
          new File(["owned image"], "task.png", { type: "image/png" }),
        ] as unknown as FileList);
      });
      await act(async () => {
        expect(hook.result.current.send()).toBe(true);
        await flushMicrotasks();
      });
      const first = ws.sent
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "chat.send");
      await act(async () => {
        ws.message({
          type: outcome === "uncertain" ? "chat.uncertain" : "error",
          sessionId: "slow-session",
          clientMessageId: first.clientMessageId,
          message: outcome === "rejected" ? "invalid input" : "worker did not acknowledge the run",
        });
        await flushMicrotasks();
      });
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
        // Failure before the retry frame is sent must not forget the original
        // uncertainty and manufacture a new ID for the next attempt.
        ws.readyState = FakeWebSocket.CLOSED;
        await act(async () => {
          expect(hook.result.current.send()).toBe(true);
          await flushMicrotasks();
        });
        expect(hook.result.current.draft).toBe("perform operation once");
        expect(hook.result.current.files.map((file) => file.name)).toEqual(["task.png"]);
        expect(hook.result.current.error).toContain("无法确认消息是否已送达");
        expect(hook.result.current.error).not.toContain("发送前与电脑的连接已改变");
        ws.readyState = FakeWebSocket.OPEN;
      }
      await act(async () => {
        expect(hook.result.current.send()).toBe(true);
        await flushMicrotasks();
      });
      const sends = ws.sent
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "chat.send");
      expect(sends).toHaveLength(2);
      expect(sends[1].text).toBe(sends[0].text);
      expect(sends[1].sessionId).toBe(sends[0].sessionId);
      expect(sends[1].attachments).toEqual(sends[0].attachments);
      if (outcome === "rejected")
        expect(sends[1].clientMessageId).not.toBe(sends[0].clientMessageId);
      else expect(sends[1].clientMessageId).toBe(sends[0].clientMessageId);
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientMessageId: sends[1].clientMessageId,
          sessionId: "slow-session",
          cwd: null,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.draft).toBe("");
      expect(hook.result.current.files).toHaveLength(0);
      expect(hook.result.current.chat.items.filter((item) => item.kind === "user")).toHaveLength(1);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });
}

for (const failure of ["connection", "upload"] as const) {
  test(`Desktop displays a ${failure} failure before sending and retains the draft`, async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => new Response(null, { status: 413 }),
      writable: true,
    });
    const hook = await renderHook(() => useDesktopController(useRemoteApp(), undefined, () => {}));
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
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
        await flushMicrotasks();
      });
      if (failure === "upload") {
        const begin = ws.sent
          .map((line) => JSON.parse(line))
          .find((event) => event.type === "attachment.upload.begin");
        await act(async () => {
          ws.message({
            type: "attachment.upload.ready",
            clientId: begin.clientId,
            uploadId: "rejected-upload",
            putUrl: "/api/mobile/uploads/rejected-upload",
            expiresAt: Date.now() + 10_000,
          });
          await flushMicrotasks();
        });
      }
      expect(hook.result.current.error).toContain(
        failure === "connection" ? "发送前与电脑的连接已改变" : "Image upload failed (413)",
      );
      expect(hook.result.current.error).toContain("消息未送达，内容和附件已保留");
      expect(hook.result.current.uncertain).toBe(false);
      expect(hook.result.current.draft).toBe("keep this task");
      expect(hook.result.current.files.map((file) => file.name)).toEqual(["kept.png"]);
      expect(
        ws.sent.map((line) => JSON.parse(line)).some((event) => event.type === "chat.send"),
      ).toBe(false);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });
}

for (const bindBeforeTimeout of [false, true]) {
  test(`an uncertain first send pins its Host session and retains its intent (early binding: ${bindBeforeTimeout})`, async () => {
    setupBrowser();
    const restoreFetch = defineTestProperty(window, "fetch", {
      value: async () => {
        throw new Error("no image requests expected");
      },
      writable: true,
    });
    const hook = await renderHook(() => {
      const app = useRemoteApp();
      return { app, controller: useDesktopController(app, undefined, () => {}) };
    });
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.activeSessionId).toBeUndefined();
      const navigation = hook.result.current.app.conversationRevision;
      await act(async () => {
        hook.result.current.controller.setDraft("first operation once");
      });
      await act(async () => {
        hook.result.current.controller.send();
        await flushMicrotasks();
      });
      const first = ws.sent
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "chat.send");
      expect(first.sessionId).toBeUndefined();
      if (bindBeforeTimeout) {
        await act(async () => {
          ws.message({
            type: "session.stream",
            sessionId: "host-chosen-session",
            seq: 1,
            event: { type: "session_title", title: "First operation" },
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.app.activeSessionId).toBe("host-chosen-session");
        expect(hook.result.current.app.conversationRevision).toBe(navigation);
      }
      await act(async () => {
        ws.message({
          type: "chat.uncertain",
          sessionId: "host-chosen-session",
          clientMessageId: first.clientMessageId,
          message: "worker did not acknowledge the run",
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.controller.draft).toBe("first operation once");
      expect(hook.result.current.controller.uncertain).toBe(true);
      expect(hook.result.current.app.notice).toContain("无法确认消息是否已送达");
      if (!bindBeforeTimeout) {
        // A late acknowledgement has no waiter to bind the UI. It must not
        // discard the pinned retry session while the restored draft remains.
        await act(async () => {
          ws.message({
            type: "chat.accepted",
            sessionId: "host-chosen-session",
            clientMessageId: first.clientMessageId,
            cwd: null,
          });
          await flushMicrotasks();
        });
        expect(hook.result.current.app.activeSessionId).toBeUndefined();
      }
      await act(async () => {
        hook.result.current.controller.send();
        await flushMicrotasks();
      });
      const sends = ws.sent
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "chat.send");
      expect(sends).toHaveLength(2);
      expect(sends[1].clientMessageId).toBe(first.clientMessageId);
      expect(sends[1].sessionId).toBe("host-chosen-session");
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          sessionId: "host-chosen-session",
          clientMessageId: first.clientMessageId,
          cwd: null,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.controller.draft).toBe("");
      expect(
        hook.result.current.app.chat.items.filter((item) => item.kind === "user"),
      ).toHaveLength(1);
      await act(async () => {
        hook.result.current.app.selectSession("another-session");
        await flushMicrotasks();
      });
      expect(hook.result.current.app.conversationRevision).not.toBe(navigation);
    } finally {
      await hook.unmount();
      restoreFetch();
    }
  });
}

describe("useRemoteApp paged pre-journal display", () => {
  test("actual selected Host streams a 3 MiB pre-journal transcript through the hook without truncation", async () => {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { SessionSnapshotStore } =
      await import("../../../desktop/src/main/SessionSnapshotStore.js");
    const { MobileOutputRecovery } =
      await import("../../../desktop/src/main/mobile-remote/output-recovery.js");
    const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "mobile-hook-pre-journal-"));
    const manager = new SessionManager(root);
    const session = manager.create(root, "claude-code/fixture", "claude-code", "old-external");
    const texts = Array.from({ length: 7 }, (_, index) => `${index}:` + "汉🙂".repeat(70_000));
    for (const text of texts) session.transcript.appendMessage("assistant", text);
    const statePath = join(root, "old-external", "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), status: "completed" }),
    );
    const f = await connected(true);
    const replies: import("@cjhyy/code-shell-core").MobileServerEvent[] = [];
    const snapshots = new SessionSnapshotStore();
    const service = new MobileOutputRecovery({
      root: () => root,
      authority: async () => "owned-project-incarnation",
      journalRequired: () => true,
      hasLiveExternalProducer: () => false,
      authenticated: (viewer, device) => viewer === "tab" && device === "device-1",
      snapshot: (id, since) => snapshots.get(id, since),
      reply: (_viewer, event) => {
        replies.push(event);
        f.ws.message(event);
      },
    });
    let readIndex = 0;
    try {
      for (let round = 0; round < 100; round++) {
        const pending = f.ws.sent.slice(readIndex);
        readIndex = f.ws.sent.length;
        if (!pending.length) break;
        await act(async () => {
          for (const line of pending) {
            const event = JSON.parse(line);
            if (
              [
                "session.select",
                "session.outputJournal",
                "session.historyView",
                "session.legacyBase",
                "session.recovery.cancel",
              ].includes(event.type)
            )
              await service.handle({ ...event, viewerId: "tab", deviceId: "device-1" });
          }
          await flushMicrotasks();
        });
      }
      expect(
        f.hook.result.current.chat.items
          .filter((item) => item.kind === "assistant")
          .map((item) => item.text),
      ).toEqual(texts);
      expect(f.hook.result.current.loading.sessionHistory).toBe(false);
      expect(f.hook.result.current.notice).toContain("已恢复保存的聊天记录");
      expect(f.hook.result.current.outputHistoryFailed).toBe(false);
      const pages = replies.filter((event) => event.type === "session.legacyBase");
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.every((event) => Buffer.byteLength(JSON.stringify(event)) <= 1024 * 1024)).toBe(
        true,
      );
      expect(
        f
          .sent()
          .some((event) =>
            ["session.history", "chat.send", "approval.respond"].includes(event.type),
          ),
      ).toBe(false);
    } finally {
      await f.hook.unmount();
      service.revoke("tab");
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function connected(historyView = false) {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        capabilities: {
          outputJournal: 1,
          legacyBasePages: 1,
          ...(historyView ? { historyView: 1 } : {}),
        },
      });
      await flushMicrotasks();
      hook.result.current.selectSession("old-external");
      await flushMicrotasks();
    });
    const start = async () => {
      const selected = sent().findLast((event) => event.type === "session.select");
      ws.message({
        type: "session.recovery.ready",
        sessionId: "old-external",
        recoveryId: selected.recoveryId,
        ok: true,
        journalRequired: false,
      });
      await flushMicrotasks();
      const read = sent().findLast((event) => event.type === "session.outputJournal");
      ws.message({
        ...read,
        page: { version: 1, status: "unavailable", frames: [], complete: true },
        snapshot: { epoch: "fresh-main", nextSeq: 1 },
        legacyBaseComplete: false,
        legacyBase: { throughEventId: "saved-tail", events: [] },
      });
      await flushMicrotasks();
      return selected;
    };
    const page = (index: number, events: Record<string, unknown>[], complete: boolean) => {
      const read = sent().findLast((event) => event.type === "session.legacyBase");
      expect(read).toBeDefined();
      const reply = {
        type: "session.legacyBase",
        sessionId: read.sessionId,
        recoveryId: read.recoveryId,
        requestId: read.requestId,
        throughEventId: "saved-tail",
        ok: true,
        index,
        events,
        complete,
        ...(complete ? {} : { next: `page-${index + events.length}` }),
      };
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(1024 * 1024);
      return reply;
    };
    return { hook, ws, sent, start, page };
  }

  test("joins all pages above 1 MiB without a second history request or invented live cursor", async () => {
    const f = await connected();
    const text = "synthetic saved answer ".repeat(30_000);
    try {
      await act(async () => {
        await f.start();
        f.ws.message(
          f.page(
            0,
            [
              { type: "session_started", sessionId: "old-external" },
              { type: "user_message", text: "saved question", clientMessageId: "saved-input" },
              { type: "text_delta", text },
            ],
            false,
          ),
        );
        await flushMicrotasks();
      });
      expect(f.hook.result.current.chat.items).toEqual([]);
      expect(f.hook.result.current.loading.sessionHistory).toBe(true);
      await act(async () => {
        f.ws.message(f.page(3, [{ type: "text_delta", text }], true));
        await flushMicrotasks();
      });
      expect(
        f.hook.result.current.chat.items.find((item) => item.kind === "assistant"),
      ).toMatchObject({ text: text + text });
      expect(f.hook.result.current.chat.items.find((item) => item.kind === "user")).toMatchObject({
        clientMessageId: "saved-input",
      });
      expect(f.hook.result.current.chat.run).toBe("idle");
      expect(f.hook.result.current.loading.sessionHistory).toBe(false);
      expect(f.hook.result.current.outputHistoryFailed).toBe(false);
      expect(f.hook.result.current.notice).toContain("已恢复保存的聊天记录");
      expect(
        f
          .sent()
          .some((event) =>
            ["session.history", "session.sync", "chat.send", "approval.respond"].includes(
              event.type,
            ),
          ),
      ).toBe(false);
      await act(async () => {
        // An unassociated Main snapshot cannot repeat the durable answer.
        f.ws.message({
          type: "session.snapshot",
          sessionId: "old-external",
          epoch: "fresh-main",
          nextSeq: 3,
          entries: [{ seq: 1, event: { type: "text_delta", text: "duplicate saved answer" } }],
        });
        await flushMicrotasks();
      });
      expect(
        f.hook.result.current.chat.items.filter((item) => item.kind === "assistant"),
      ).toHaveLength(1);
      expect(
        f.hook.result.current.chat.items.find((item) => item.kind === "assistant"),
      ).toMatchObject({ text: text + text });
    } finally {
      await f.hook.unmount();
    }
  });

  test("a retained legacy selection still fails closed when the Host revokes it", async () => {
    const f = await connected();
    try {
      let selected: any;
      await act(async () => {
        selected = await f.start();
        f.ws.message(
          f.page(
            0,
            [
              { type: "session_started", sessionId: "old-external" },
              { type: "text_delta", text: "saved display" },
            ],
            true,
          ),
        );
        await flushMicrotasks();
        f.ws.message({
          type: "session.recovery.ready",
          sessionId: "old-external",
          recoveryId: selected.recoveryId,
          ok: false,
        });
        await flushMicrotasks();
      });
      expect(f.hook.result.current.outputHistoryFailed).toBe(true);
      expect(f.hook.result.current.loading.sessionHistory).toBe(false);
      expect(
        await f.hook.result.current.sendChat({ text: "must stay local", attachments: [] }),
      ).toBe(false);
      expect(f.sent().some((event) => event.type === "chat.send")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });

  test("late final pages cannot overwrite a newly selected conversation", async () => {
    const f = await connected();
    try {
      await act(async () => {
        await f.start();
        const late = f.page(
          0,
          [
            { type: "session_started", sessionId: "old-external" },
            { type: "text_delta", text: "retired old answer" },
          ],
          true,
        );
        f.hook.result.current.selectSession("different-session");
        f.ws.message(late);
        await flushMicrotasks();
      });
      expect(f.hook.result.current.activeSessionId).toBe("different-session");
      expect(f.hook.result.current.chat.items).toEqual([]);
      expect(f.hook.result.current.loading.sessionHistory).toBe(true);
    } finally {
      await f.hook.unmount();
    }
  });

  test("display-only pages cannot clear an explicit repair fence", async () => {
    const f = await connected();
    try {
      await act(async () => {
        await f.start();
        f.ws.message(
          f.page(
            0,
            [
              { type: "session_started", sessionId: "old-external" },
              { type: "text_delta", text: "before repair" },
            ],
            true,
          ),
        );
        await flushMicrotasks();
      });
      await act(async () => {
        const applying = f.hook.result.current.applySessionOutputRecovery!("old-external", {
          planId: "reviewed-plan",
          acceptHistoricalGap: true,
        });
        const request = f.sent().findLast((event) => event.type === "session.outputRecovery.apply");
        f.ws.message({
          ...request,
          result: { status: "applied", sessionId: "old-external", historicalGap: true },
        });
        await applying;
        await f.start();
        f.ws.message(
          f.page(
            0,
            [
              { type: "session_started", sessionId: "old-external" },
              { type: "text_delta", text: "unproven replacement" },
            ],
            true,
          ),
        );
        await flushMicrotasks();
      });
      expect(f.hook.result.current.outputHistoryFailed).toBe(true);
      expect(f.hook.result.current.loading.sessionHistory).toBe(false);
      expect(
        f.hook.result.current.chat.items.some(
          (item) => item.kind === "assistant" && item.text === "unproven replacement",
        ),
      ).toBe(false);
      expect(
        await f.hook.result.current.sendChat({
          text: "held until real journal joins",
          attachments: [],
        }),
      ).toBe(false);
      expect(f.sent().some((event) => event.type === "chat.send")).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });
});

describe("useRemoteApp native output journal", () => {
  test("3 MiB legacy base crosses the real hook socket and selected MobileOutputRecovery host", async () => {
    const f = await connectedJournal(true);
    try {
      await f.pump();
      const assistants = f.hook.result.current.chat.items.filter(
        (item) => item.kind === "assistant",
      );
      expect(assistants.map((item) => item.text).join("")).toBe(
        Array.from({ length: 7 }, (_, index) => `${index}:` + "汉🙂".repeat(70_000)).join("") +
          "汉🙂".repeat(12_000 * 30),
      );
      const basePages = f.replies.filter((event: any) => event.type === "session.legacyBase");
      expect(basePages.length).toBeGreaterThan(1);
      expect(
        basePages.every((event) => Buffer.byteLength(JSON.stringify(event)) <= 1024 * 1024),
      ).toBe(true);
      expect(f.hook.result.current.chat.run).toBe("running");
    } finally {
      await f.cleanup();
    }
  });
  async function connectedJournal(largeBase = false) {
    const { SessionManager } = await import("@cjhyy/code-shell-core");
    const { SessionOutputJournal, SessionOutputCoverageStore } =
      await import("@cjhyy/code-shell-core/internal");
    const { SessionSnapshotStore } =
      await import("../../../desktop/src/main/SessionSnapshotStore.js");
    const { MobileOutputRecovery } =
      await import("../../../desktop/src/main/mobile-remote/output-recovery.js");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "mobile-hook-journal-"));
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "native");
    if (largeBase)
      for (let index = 0; index < 7; index++)
        session.transcript.append("message", {
          role: "assistant",
          content: `${index}:` + "汉🙂".repeat(70_000),
        });
    manager.startSessionRun(session.state, "run");
    let writer = new SessionOutputJournal(
      root,
      "native",
      "run",
      session.transcript.getEvents().at(-1)!.id,
    );
    const createSnapshots = () =>
      new SessionSnapshotStore({
        maxPerSession: 2,
        coverage: new SessionOutputCoverageStore(() => root),
      });
    let snapshots = createSnapshots();
    const publish = (event: import("@cjhyy/code-shell-core").StreamEvent) => {
      const raw = { ...event, outputCursor: writer.append(event) };
      return {
        type: "session.stream" as const,
        sessionId: "native",
        epoch: snapshots.epoch,
        ...snapshots.append("native", raw),
      };
    };
    publish({ type: "session_user_message", text: "question", clientMessageId: "stable-submit" });
    publish({ type: "stream_request_start", turnNumber: 1, messageId: "reply" });
    for (let index = 0; index < 30; index++)
      publish({ type: "text_delta", text: "汉🙂".repeat(12000) });
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    let ws = FakeWebSocket.instances[0]!;
    let viewerId = "tab";
    let revoked = false;
    const replies: unknown[] = [];
    let beforeWire:
      | ((event: import("@cjhyy/code-shell-core").MobileServerEvent) => void)
      | undefined;
    const service = new MobileOutputRecovery({
      root: () => root,
      authority: async () => {
        if (revoked) throw new Error("project no longer mounted");
        return "project-root-incarnation";
      },
      snapshot: () => snapshots.get("native"),
      reply: (_viewer, event) => {
        replies.push(event);
        beforeWire?.(event);
        ws.message(event);
      },
    });
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        capabilities: { outputJournal: 1, ...(largeBase ? { legacyBasePages: 1 } : {}) },
      });
      await flushMicrotasks();
      hook.result.current.selectSession("native");
      await flushMicrotasks();
    });
    let readIndex = 0;
    const pump = async (
      beforeReply?: (event: import("@cjhyy/code-shell-core").MobileClientEvent) => void,
    ) => {
      for (let round = 0; round < 100; round++) {
        const pending = ws.sent.slice(readIndex);
        readIndex = ws.sent.length;
        if (!pending.length) break;
        await act(async () => {
          for (const line of pending) {
            const event = JSON.parse(line);
            if (
              [
                "session.select",
                "session.outputJournal",
                "session.legacyBase",
                "session.recovery.cancel",
                "ccRoom.openSession",
              ].includes(event.type)
            ) {
              beforeReply?.(event);
              await service.handle({ ...event, viewerId, deviceId: "device-1" });
            }
          }
          await flushMicrotasks();
        });
      }
    };
    return {
      hook,
      get ws() {
        return ws;
      },
      pump,
      publish,
      disconnect: async () => {
        service.revoke(viewerId);
        await act(async () => {
          ws.close();
          await flushMicrotasks();
        });
      },
      reconnect: async () => {
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          await flushMicrotasks();
        });
        ws = FakeWebSocket.instances.at(-1)!;
        viewerId = `tab-${FakeWebSocket.instances.length}`;
        readIndex = 0;
        await act(async () => {
          ws.open();
          ws.message({
            type: "auth.ok",
            device: { id: "device-1", name: "Phone" },
            capabilities: { outputJournal: 1, ...(largeBase ? { legacyBasePages: 1 } : {}) },
          });
          await flushMicrotasks();
        });
      },
      observe: (raw: Record<string, unknown>) => ({
        type: "session.stream",
        sessionId: "native",
        epoch: snapshots.epoch,
        ...snapshots.append("native", raw),
      }),
      startNextRun: (id: string) => {
        manager.startSessionRun(manager.readSessionState("native")!, id);
        writer = new SessionOutputJournal(root, "native", id);
      },
      replies,
      beforeWire: (callback: typeof beforeWire) => {
        beforeWire = callback;
      },
      root,
      service,
      restart: () => {
        snapshots = createSnapshots();
      },
      revoke: () => {
        revoked = true;
      },
      cleanup: async () => {
        await hook.unmount();
        rmSync(root, { recursive: true, force: true });
      },
    };
  }
  const text = (chat: ReturnType<typeof useRemoteApp>["chat"]) =>
    chat.items
      .filter((item) => item.kind === "assistant")
      .map((item) => item.text)
      .join("");

  test("reconnecting restores a durable code-block tail and terminal missed while offline without another send", async () => {
    const f = await connectedJournal();
    const prefix = "汉🙂".repeat(12000 * 30) + "\n```\ncodex/testing/c4-str";
    const tail = "eam\ncodex/testing/another-branch\n```\nSaved final paragraph.";
    try {
      f.publish({ type: "text_delta", text: "\n```\ncodex/testing/c4-str" });
      await f.pump();
      expect(text(f.hook.result.current.chat)).toBe(prefix);
      expect(f.hook.result.current.chat.run).toBe("running");
      const first = f.ws;
      await f.disconnect();
      // The producer completes independently; neither notification reaches this tab.
      f.publish({ type: "text_delta", text: tail });
      f.publish({ type: "turn_complete", reason: "completed" });
      expect(f.hook.result.current.status).toBe("offline");
      expect(text(f.hook.result.current.chat)).toBe(prefix);
      await f.reconnect();
      expect(f.ws).not.toBe(first);
      expect(f.hook.result.current.status).toBe("online");
      await f.pump();
      expect(f.hook.result.current.activeSessionId).toBe("native");
      expect(text(f.hook.result.current.chat)).toBe(prefix + tail);
      expect(f.hook.result.current.chat.run).toBe("completed");
      expect(f.hook.result.current.loading.sessionHistory).toBe(false);
      expect(f.hook.result.current.outputHistoryFailed).toBe(false);
      expect(
        f.hook.result.current.chat.items
          .filter((item) => item.kind === "assistant")
          .every((item) => item.done),
      ).toBe(true);
      const sent = FakeWebSocket.instances.flatMap((socket) =>
        socket.sent.map((line) => JSON.parse(line)),
      );
      expect(sent.filter((event) => event.type === "session.select")).toHaveLength(2);
      expect(
        sent.some((event) =>
          ["chat.send", "approval.respond", "session.create"].includes(event.type),
        ),
      ).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  test("actual hook hydrates evicted multi-page native output then repairs a same-epoch gap without showing suffix", async () => {
    const f = await connectedJournal();
    try {
      await f.pump();
      expect(text(f.hook.result.current.chat)).toBe("汉🙂".repeat(12000 * 30));
      expect(f.hook.result.current.chat.items.find((item) => item.kind === "user")).toMatchObject({
        clientMessageId: "stable-submit",
      });
      f.publish({ type: "text_delta", text: "missed-" });
      const suffix = f.publish({ type: "text_delta", text: "suffix" });
      await act(async () => {
        f.ws.message(suffix);
        await flushMicrotasks();
      });
      expect(text(f.hook.result.current.chat)).not.toContain("suffix");
      await f.pump();
      expect(text(f.hook.result.current.chat)).toBe("汉🙂".repeat(12000 * 30) + "missed-suffix");
      expect(f.hook.result.current.chat.run).toBe("running");
      f.restart();
      const terminal = f.publish({ type: "turn_complete", reason: "completed" });
      await act(async () => {
        f.ws.message(terminal);
        await flushMicrotasks();
      });
      await f.pump();
      expect(text(f.hook.result.current.chat)).toBe("汉🙂".repeat(12000 * 30) + "missed-suffix");
      expect(f.hook.result.current.chat.run).toBe("completed");
    } finally {
      await f.cleanup();
    }
  });

  test("stable preliminary input for a subsequent real Run waits then joins its recorded boundary", async () => {
    const f = await connectedJournal();
    try {
      await f.pump();
      const before = text(f.hook.result.current.chat);
      await act(async () => {
        f.ws.message(
          f.observe({
            type: "session_user_message",
            text: "follow up",
            clientMessageId: "follow-submit",
          }),
        );
        await flushMicrotasks();
      });
      expect(f.hook.result.current.notice).toBeUndefined();
      expect(text(f.hook.result.current.chat)).toBe(before);
      f.startNextRun("follow-run");
      // Engine's replay anchor is committed before its published start boundary.
      f.publish({
        type: "session_user_message",
        text: "follow up",
        clientMessageId: "follow-submit",
      });
      await act(async () => {
        f.ws.message(
          f.publish({
            type: "session_started",
            sessionId: "native",
            runId: "follow-run",
            clientMessageId: "follow-submit",
          }),
        );
        f.ws.message(
          f.publish({ type: "stream_request_start", turnNumber: 1, messageId: "follow-reply" }),
        );
        f.ws.message(f.publish({ type: "text_delta", text: "follow-answer" }));
        f.ws.message(f.publish({ type: "turn_complete", reason: "completed" }));
        await flushMicrotasks();
      });
      await f.pump();
      expect(text(f.hook.result.current.chat)).toBe(before + "follow-answer");
      expect(
        f.hook.result.current.chat.items.filter(
          (item) => item.kind === "user" && item.clientMessageId === "follow-submit",
        ),
      ).toHaveLength(1);
      expect(f.hook.result.current.chat.run).toBe("completed");
      expect(f.hook.result.current.notice).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });

  test("an already recorded submit retry rejoins without a new start or duplicate user bubble", async () => {
    const f = await connectedJournal();
    try {
      await f.pump();
      const before = text(f.hook.result.current.chat);
      await act(async () => {
        f.ws.message(
          f.observe({
            type: "session_user_message",
            text: "retry text is not a new task",
            clientMessageId: "stable-submit",
          }),
        );
        await flushMicrotasks();
      });
      await f.pump();
      await act(async () => {
        f.ws.message(f.observe({ type: "session_title", title: "retry joined" }));
        await flushMicrotasks();
      });
      expect(text(f.hook.result.current.chat)).toBe(before);
      expect(f.hook.result.current.chat.items.filter((item) => item.kind === "user")).toMatchObject(
        [{ text: "question", clientMessageId: "stable-submit" }],
      );
      expect(f.hook.result.current.chat.title).toBe("retry joined");
      expect(f.hook.result.current.notice).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });

  test("pending preliminary input cannot be bypassed by another start or ordinary suffix/terminal", async () => {
    const f = await connectedJournal();
    try {
      await f.pump();
      const before = text(f.hook.result.current.chat);
      f.startNextRun("other-run");
      await act(async () => {
        f.ws.message(
          f.observe({
            type: "session_user_message",
            text: "pending",
            clientMessageId: "pending-submit",
          }),
        );
        f.ws.message(
          f.publish({
            type: "session_started",
            sessionId: "native",
            runId: "other-run",
            clientMessageId: "other-submit",
          }),
        );
        f.ws.message(f.publish({ type: "text_delta", text: "must-wait" }));
        f.ws.message(f.publish({ type: "turn_complete", reason: "completed" }));
        await flushMicrotasks();
      });
      expect(text(f.hook.result.current.chat)).toBe(before);
      expect(f.hook.result.current.chat.run).not.toBe("completed");
      expect(f.hook.result.current.notice).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });

  test("an input arriving after a frozen reply capture retains display and has a bounded wait", async () => {
    const f = await connectedJournal();
    try {
      await f.pump();
      const before = text(f.hook.result.current.chat);
      f.beforeWire((event) => {
        if (event.type !== "session.outputJournal" || !event.page.complete) return;
        f.beforeWire(undefined);
        f.ws.message(
          f.observe({
            type: "session_user_message",
            text: "after capture",
            clientMessageId: "late-submit",
          }),
        );
      });
      f.publish({ type: "text_delta", text: "missing" });
      await act(async () => {
        f.ws.message(f.publish({ type: "text_delta", text: "suffix" }));
        await flushMicrotasks();
      });
      await f.pump();
      expect(text(f.hook.result.current.chat)).toBe(before);
      expect(f.hook.result.current.notice).toBeUndefined();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10_050));
        await flushMicrotasks();
      });
      expect(text(f.hook.result.current.chat)).toBe(before);
      expect(f.hook.result.current.outputHistoryFailed).toBe(true);
      expect(f.hook.result.current.notice).toBeUndefined();
      f.startNextRun("late-run");
      await act(async () => {
        f.ws.message(
          f.publish({
            type: "session_started",
            sessionId: "native",
            runId: "late-run",
            clientMessageId: "late-submit",
          }),
        );
        f.ws.message(f.publish({ type: "turn_complete", reason: "completed" }));
        await flushMicrotasks();
      });
      expect(text(f.hook.result.current.chat)).toBe(before);
      expect(f.hook.result.current.chat.run).not.toBe("completed");
    } finally {
      await f.cleanup();
    }
  });

  for (const fault of ["revoke", "corrupt", "room"] as const) {
    test(`actual hook retains visible content behind ${fault} recovery barrier`, async () => {
      const f = await connectedJournal();
      try {
        await f.pump();
        const before = text(f.hook.result.current.chat);
        f.publish({ type: "text_delta", text: "lost" });
        const suffix = f.publish({ type: "text_delta", text: "must-not-display" });
        await act(async () => {
          f.ws.message(suffix);
          await flushMicrotasks();
        });
        if (fault === "revoke") f.revoke();
        else if (fault === "corrupt") {
          const { truncateSync } = await import("node:fs");
          truncateSync(`${f.root}/native/output-journal.jsonl`, 0);
        } else {
          await act(async () => {
            f.hook.result.current.openCcSession("cc-session", "/fixture", "default");
            await flushMicrotasks();
          });
        }
        await f.pump();
        expect(text(f.hook.result.current.chat)).toBe(before);
        expect(f.hook.result.current.outputHistoryFailed).toBe(fault !== "room");
        expect(f.hook.result.current.notice).toBeUndefined();
        expect(f.hook.result.current.chat.run).not.toBe("completed");
      } finally {
        await f.cleanup();
      }
    });
  }

  test("an unsequenced raw stream cannot bypass negotiated journal coverage", async () => {
    const f = await connectedJournal();
    try {
      await f.pump();
      const before = text(f.hook.result.current.chat);
      await act(async () => {
        f.ws.message({
          method: "agent/streamEvent",
          params: { sessionId: "native", event: { type: "text_delta", text: "raw-bypass" } },
        });
        f.ws.message({
          method: "agent/streamEvent",
          params: { sessionId: "native", event: { type: "turn_complete", reason: "completed" } },
        });
        await flushMicrotasks();
      });
      expect(text(f.hook.result.current.chat)).toBe(before);
      expect(f.hook.result.current.chat.run).not.toBe("completed");
      expect(f.hook.result.current.outputHistoryFailed).toBe(true);
      expect(f.hook.result.current.notice).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });

  test("legacy peer same-epoch missing frame cannot advance visible output or claim completion", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
        hook.result.current.selectSession("legacy");
        for (const [seq, event] of [
          [1, { type: "stream_request_start", turnNumber: 1 }],
          [2, { type: "text_delta", text: "visible" }],
          [4, { type: "text_delta", text: "missing-prefix-suffix" }],
          [5, { type: "turn_complete", reason: "completed" }],
        ] as const)
          ws.message({ type: "session.stream", sessionId: "legacy", epoch: "same", seq, event });
        await flushMicrotasks();
      });
      expect(text(hook.result.current.chat)).toBe("visible");
      expect(hook.result.current.chat.run).toBe("running");
      expect(hook.result.current.notice).toBeTruthy();
    } finally {
      await hook.unmount();
    }
  });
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
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        capabilities: modelSelection ? { ccRoomModelSelection: 1 } : {},
      });
      ws.message({ type: "room.projects.ok", projects: [{ path: "/repo", name: "repo" }] });
      await flushMicrotasks();
    });
    await act(async () => {
      hook.result.current.selectProject("/repo");
      hook.result.current.openCcSession("thread-cli", "/repo", "bypassPermissions");
      await flushMicrotasks();
      ws.message({
        type: "ccRoom.opened",
        roomId: room.id,
        sessionId: "thread-cli",
        status: "running",
      });
      ws.message({ type: "room.list.ok", rooms: [room] });
      await flushMicrotasks();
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
        ws.message({
          type: "ccRoom.transcriptSubscribed",
          roomId: room.id,
          sessionId: "thread-cli",
          active: true,
          messages: [{ role: "user", text: "kept transcript" }],
          hasMore: false,
          totalCount: 1,
          roomCursor: 1,
        });
        await flushMicrotasks();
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
      expect(sent().filter((event) => event.type === "ccRoom.subscribeTranscript")).toHaveLength(1);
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
      expect(
        ws.sent
          .map((payload) => JSON.parse(payload))
          .filter((event) => event.type === "ccRoom.subscribeTranscript"),
      ).toEqual([]);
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
        sent().filter((event) => event.type === "ccRoom.subscribeTranscript").length;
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
        ws.message({
          type: "ccRoom.transcriptSubscribed",
          roomId: room.id,
          sessionId: "thread-cli",
          active: true,
          messages: [],
          hasMore: false,
          totalCount: 0,
          roomCursor: 0,
        });
        await flushMicrotasks();
        const history = sent().findLast((event) => event.type === "room.history");
        ws.message({
          type: "room.history.ok",
          roomId: room.id,
          requestId: history.requestId,
          messages: [],
          latestSeq: 0,
          page: { snapshotId: "snapshot", throughSeq: 0, complete: true },
        });
        ws.message({
          type: "room.message",
          roomId: room.id,
          msg: {
            seq: 1,
            from: "agent",
            type: "tool",
            tool: "Bash",
            toolId: "t1",
            summary: "sleep",
          },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.chat.run).toBe("running");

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

  async function runningRoom() {
    const fixture = await openRoom();
    const { ws, sent } = fixture;
    await act(async () => {
      ws.message({
        type: "ccRoom.transcriptSubscribed",
        roomId: room.id,
        sessionId: "thread-cli",
        active: true,
        messages: [],
        hasMore: false,
        totalCount: 0,
        roomCursor: 0,
      });
      await flushMicrotasks();
      const history = sent().findLast((event) => event.type === "room.history");
      ws.message({
        type: "room.history.ok",
        roomId: room.id,
        requestId: history.requestId,
        messages: [],
        latestSeq: 0,
        page: { snapshotId: "snapshot", throughSeq: 0, complete: true },
      });
      ws.message({
        type: "room.message",
        roomId: room.id,
        msg: { seq: 1, from: "agent", type: "tool", tool: "Bash", toolId: "t1", summary: "sleep" },
      });
      await flushMicrotasks();
    });
    expect(fixture.hook.result.current.chat.run).toBe("running");
    return fixture;
  }

  test("a room wait survives reconnect and paging once without clearing approvals or ending a turn", async () => {
    const { hook, ws: first, approval } = await runningRoom();
    let ws = first;
    const reply = { seq: 2, ts: 20, from: "agent", type: "text", text: "reply" };
    const wait = { seq: 3, ts: 30, from: "system", type: "status", text: "waiting" };
    const live = (msg: unknown, roomId = room.id) =>
      ws.message({ type: "room.message", roomId, msg });
    const items = () => hook.result.current.chat.items.map((item) => item.kind);
    try {
      await act(async () => {
        approval("still-open");
        live(wait, "other-room");
        live(reply);
        live(wait);
        live(wait);
        await flushMicrotasks();
      });
      expect(items()).toEqual(["tool", "assistant", "system"]);
      expect(hook.result.current.chat.run).toBe("running");
      expect(hook.result.current.approvals.map((a) => a.requestId)).toContain("still-open");
      await act(async () => {
        ws.close();
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      ws = FakeWebSocket.instances.at(-1)!;
      expect(ws).not.toBe(first);
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        await flushMicrotasks();
        ws.message({
          type: "ccRoom.transcriptSubscribed",
          roomId: room.id,
          sessionId: "thread-cli",
          active: true,
          messages: [{ role: "assistant", text: "continued", ts: 40 }],
          hasMore: true,
          totalCount: 2,
          startIndex: 1,
          roomCursor: 4,
          roomActivity: [wait, wait],
        });
        await flushMicrotasks();
        const request = ws.sent
          .map((line) => JSON.parse(line))
          .findLast((e) => e.type === "room.history");
        expect(request.sinceSeq).toBe(4);
        const next = { ...wait, seq: 5, ts: 50, text: "waiting again" };
        live(next);
        ws.message({
          type: "room.history.ok",
          roomId: room.id,
          requestId: request.requestId,
          messages: [next],
          latestSeq: 5,
          page: { snapshotId: "catchup", throughSeq: 5, complete: true },
        });
        live(wait);
        await flushMicrotasks();
      });
      expect(items()).toEqual(["assistant", "system"]);
      await act(async () => {
        const loaded = hook.result.current.loadEarlierHistory!();
        await flushMicrotasks();
        ws.message({
          type: "ccRoom.readHistory.ok",
          sessionId: "thread-cli",
          messages: [{ role: "assistant", text: "reply", ts: 20 }],
          hasMore: false,
          totalCount: 2,
          startIndex: 0,
          before: 1,
        });
        await loaded;
      });
      expect(items()).toEqual(["assistant", "system", "assistant", "system"]);
      expect(hook.result.current.chat.items.map((item) => "text" in item && item.text)).toEqual([
        "reply",
        "waiting",
        "continued",
        "waiting again",
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("a late wait in a plain room cannot reappear after its sequence leaves the recent set", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const request = (type: string) =>
      ws.sent.map((line) => JSON.parse(line)).findLast((e) => e.type === type);
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", capabilities: { roomCreate: 1 } });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.createCcRoom?.(room.cwd, room.kind, "default");
        await flushMicrotasks();
        ws.message({
          type: "room.opened",
          roomId: room.id,
          status: "running",
          requestId: request("room.create").requestId,
        });
        await flushMicrotasks();
      });
      const wait = { from: "system", type: "status", seq: 2, text: "old wait" };
      const rows = [
        { from: "agent", type: "text", seq: 1, text: "reply" },
        wait,
        ...Array.from({ length: 1000 }, (_, i) => ({
          from: "system",
          type: "approval",
          seq: i + 3,
        })),
        { from: "agent", type: "turn_end", seq: 1003, reason: "completed" },
        { from: "agent", type: "text", seq: 1004, text: "new turn" },
      ];
      await act(async () => {
        for (let start = 0; start < rows.length; start += 200) {
          const complete = start + 200 >= rows.length;
          ws.message({
            type: "room.history.ok",
            roomId: room.id,
            requestId: request("room.history").requestId,
            messages: rows.slice(start, start + 200),
            latestSeq: rows.length,
            page: {
              snapshotId: "many",
              throughSeq: rows.length,
              complete,
              nextCursor: complete ? undefined : String(start + 200),
            },
          });
        }
        ws.message({ type: "room.message", roomId: room.id, msg: wait });
        await flushMicrotasks();
      });
      expect(hook.result.current.chat.items.map((i) => i.kind)).toEqual([
        "assistant",
        "system",
        "assistant",
      ]);
      expect(hook.result.current.chat.run).toBe("running");
    } finally {
      await hook.unmount();
    }
  });

  test("a room closed on Desktop (only an authoritative room list arrives) ends the remote run", async () => {
    const { hook, ws } = await runningRoom();
    try {
      // Desktop's close path republishes the room list; no room.closed reaches this phone.
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [{ ...room, open: false }] });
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

  test("assistant output in another room marks it unread; opening it clears unread and approvals", async () => {
    const { hook, ws, sent } = await openRoom();
    try {
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [room, other] });
        ws.message({
          type: "room.message",
          roomId: other.id,
          msg: { seq: 1, from: "agent", type: "tool", tool: "Bash", summary: "ls" },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention).toEqual([]);
      await act(async () => {
        ws.message({
          type: "room.message",
          roomId: other.id,
          msg: { seq: 2, from: "agent", type: "text", text: "done" },
        });
        ws.message({
          type: "ccRoom.approvalRequest",
          roomId: other.id,
          req: { requestId: "o-1", toolName: "Bash", input: {} },
        });
        // Output of the viewed room is read already.
        ws.message({
          type: "room.message",
          roomId: room.id,
          msg: { seq: 1, from: "agent", type: "text", text: "here" },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.roomAttention).toEqual([
        expect.objectContaining({ roomId: other.id, unread: true, approvalIds: ["o-1"] }),
      ]);

      await act(async () => {
        hook.result.current.openCcSession("thread-other", "/repo", "bypassPermissions", "codex");
        await flushMicrotasks();
      });
      const open = sent().findLast((event) => event.type === "ccRoom.openSession");
      expect(open).toMatchObject({ sessionId: "thread-other", kind: "codex" });
      await act(async () => {
        ws.message({
          type: "ccRoom.opened",
          roomId: other.id,
          sessionId: "thread-other",
          status: "running",
          requestId: open.requestId,
        });
        await flushMicrotasks();
        // The Host replays the still-pending request on open: one card, in this room.
        ws.message({
          type: "ccRoom.approvalRequest",
          roomId: other.id,
          req: { requestId: "o-1", toolName: "Bash", input: {} },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeRoomId).toBe(other.id);
      expect(hook.result.current.approvals.map((a) => a.requestId)).toEqual(["o-1"]);
      expect(hook.result.current.roomAttention).toEqual([]);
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

  test("earlier CLI history pages prepend in order, ignore stale replies and stop at the start", async () => {
    const { hook, ws, sent } = await openRoom();
    const msg = (n: number) => ({ role: "user" as const, text: `m${n}` });
    const texts = () =>
      hook.result.current.chat.items.flatMap((item) =>
        item.kind === "user" || item.kind === "assistant" ? [item.text] : [],
      );
    try {
      await act(async () => {
        ws.message({
          type: "ccRoom.transcriptSubscribed",
          roomId: room.id,
          sessionId: "thread-cli",
          active: true,
          messages: [msg(8), msg(9)],
          hasMore: true,
          totalCount: 10,
          roomCursor: 0,
        });
        await flushMicrotasks();
        const history = sent().findLast((event) => event.type === "room.history");
        ws.message({
          type: "room.history.ok",
          roomId: room.id,
          requestId: history.requestId,
          messages: [],
          latestSeq: 0,
          page: { snapshotId: "snapshot", throughSeq: 0, complete: true },
        });
        ws.message({
          type: "room.message",
          roomId: room.id,
          msg: { seq: 1, from: "agent", type: "text", text: "live" },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.historyHasEarlier).toBe(true);
      let loaded!: Promise<void>;
      await act(async () => {
        loaded = hook.result.current.loadEarlierHistory!();
        await flushMicrotasks();
      });
      const request = sent().findLast((event) => event.type === "ccRoom.readHistory");
      expect(request).toMatchObject({ sessionId: "thread-cli", cwd: "/repo", before: 8, limit: 8 });
      expect(hook.result.current.historyLoadingEarlier).toBe(true);
      await act(async () => {
        // A late reply for another boundary is not this page.
        ws.message({
          type: "ccRoom.readHistory.ok",
          sessionId: "thread-cli",
          messages: [msg(4)],
          hasMore: true,
          totalCount: 10,
          startIndex: 4,
          before: 5,
        });
        ws.message({
          type: "ccRoom.readHistory.ok",
          sessionId: "thread-cli",
          messages: [0, 1, 2, 3, 4, 5, 6, 7].map(msg),
          hasMore: false,
          totalCount: 10,
          startIndex: 0,
          before: 8,
        });
        await loaded;
        await flushMicrotasks();
      });
      expect(texts()).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "live"]);
      expect(hook.result.current.historyHasEarlier).toBe(false);
      expect(hook.result.current.historyLoadingEarlier).toBe(false);
      await expect(hook.result.current.loadEarlierHistory!()).rejects.toThrow();
    } finally {
      await hook.unmount();
    }
  });


  test("linked cold history retains the occupied input and pages it once by its original order", async () => {
    const { hook, ws, sent } = await openRoom();
    const row = {
      seq: 6, ts: 60, from: "user", type: "text", text: "held input",
      attachments: [1, 2, 3].map((n) => ({ name: `photo-${n}.png`, path: `attachments/${n}.png`, size: n })),
    };
    const reason = {
      seq: 7, ts: 70, from: "system", type: "error", reason: "thread_occupied",
      text: "原线程正在占用", summary: "原线程 · original-id",
    };
    const linked = {
      type: "ccRoom.transcriptSubscribed", roomId: room.id, sessionId: "thread-cli",
      active: true, messages: [{ role: "assistant", text: "writer-echo", ts: 80 }],
      hasMore: true, totalCount: 3, startIndex: 2, roomCursor: 8, roomActivity: [row, reason],
    };
    const page = {
      type: "ccRoom.readHistory.ok", sessionId: "thread-cli",
      messages: [{ role: "user", text: "original", ts: 15 }, { role: "assistant", text: "answer", ts: 50 }],
      hasMore: false, totalCount: 3, startIndex: 0, before: 2,
    };
    const visible = () => hook.result.current.chat.items.flatMap((item) =>
      item.kind === "user" || item.kind === "assistant" || item.kind === "system_error" ? [item] : [],
    );
    try {
      await act(async () => {
        ws.message({ ...linked, roomId: "wrong-room" });
        ws.message({ ...linked, sessionId: "wrong-thread" });
        ws.message(linked);
        await flushMicrotasks();
        const history = sent().findLast((event) => event.type === "room.history");
        expect(history).toMatchObject({ roomId: room.id, sinceSeq: 8 });
        ws.message({ type: "room.history.ok", roomId: room.id, requestId: history.requestId,
          messages: [], latestSeq: 8, page: { snapshotId: "occ", throughSeq: 8, complete: true } });
        for (const msg of [row, reason, row, reason])
          ws.message({ type: "room.message", roomId: room.id, msg });
        await flushMicrotasks();
      });
      expect(visible().map((item) => item.text)).toEqual(["writer-echo"]);
      let loading!: Promise<void>;
      await act(async () => {
        loading = hook.result.current.loadEarlierHistory!();
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({ ...page, sessionId: "wrong-thread" });
        ws.message(page);
        ws.message(page);
        await loading;
      });
      expect(visible().map((item) => item.text)).toEqual(["original", "answer", "held input", "原线程正在占用", "writer-echo"]);
      expect(visible()[2]).toMatchObject({ kind: "user", attachments: row.attachments });
      expect(visible()[3]).toMatchObject({ kind: "system_error", detail: reason.summary });
    } finally {
      await hook.unmount();
    }
  });

  test("a room list that still shows the room running keeps the run", async () => {
    const { hook, ws } = await runningRoom();
    try {
      await act(async () => {
        ws.message({ type: "room.list.ok", rooms: [{ ...room, open: true }] });
        ws.message({ type: "room.list.ok", rooms: [{ ...room }] });
        await flushMicrotasks();
      });
      expect(hook.result.current.chat.run).toBe("running");
    } finally {
      await hook.unmount();
    }
  });
});

describe("remote subagents", () => {
  async function parentWithChild() {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const sent = () => ws.sent.map((line) => JSON.parse(line));
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", capabilities: {} });
      await flushMicrotasks();
      hook.result.current.selectSession("parent");
      await flushMicrotasks();
      ws.message({
        type: "session.history.ok",
        sessionId: "parent",
        events: [
          { type: "stream_request_start", messageId: "p" },
          { type: "text_delta", text: "parent text" },
          { type: "agent_start", agentId: "child", name: "Explorer" },
          { type: "text_delta", agentId: "child", text: "child prose" },
          { type: "tool_use_start", agentId: "child", toolCall: { id: "t1", toolName: "Read" } },
        ],
      });
      await flushMicrotasks();
    });
    return { hook, ws, sent };
  }

  test("a denied child refresh retires the last catalog, transcript and controls", async () => {
    const { hook, ws, sent } = await parentWithChild();
    try {
      const agents = () => hook.result.current.subagents!;
      const read = async (error?: string) => {
        await act(async () => {
          if (error) agents().refresh();
          else agents().open("parent", "child");
          await flushMicrotasks();
        });
        await act(async () => {
          ws.message({
            type: "session.subagents.ok",
            requestId: sent().findLast((event) => event.type === "session.subagents")!.requestId,
            sessionId: "parent",
            agents: error ? [] : [{ sessionId: "child", title: "Explorer", status: "active" }],
            error,
          });
          ws.message({
            type: "session.subagentTranscript.ok",
            requestId: sent().findLast((event) => event.type === "session.subagentTranscript")!
              .requestId,
            parentSessionId: "parent",
            sessionId: "child",
            events: error ? [] : [{ type: "text_delta", text: "child prose" }],
            control: { attempt: "f5f38948-7855-47ac-9b65-a4d7b5c5f19d", canGuide: true },
            error,
          });
          await flushMicrotasks();
        });
      };
      await read();
      expect(agents().view).toMatchObject({
        catalog: [{ title: "Explorer", sessionId: "child", status: "active" }],
        control: { canGuide: true },
        transcript: expect.anything(),
      });
      await read("Access denied");
      expect(agents().view).toMatchObject({
        catalog: [],
        transcript: undefined,
        control: undefined,
      });
    } finally {
      await hook.unmount();
    }
  });

  test("a refused child catalog invalidates the parallel transcript and its controls", async () => {
    const { hook, ws, sent } = await parentWithChild();
    try {
      const agents = () => hook.result.current.subagents!;
      await act(async () => {
        agents().open("parent", "child");
        await flushMicrotasks();
      });
      const attempt = "f5f38948-7855-47ac-9b65-a4d7b5c5f19d";
      const reply = () => ({
        type: "session.subagentTranscript.ok",
        requestId: sent().findLast((e) => e.type === "session.subagentTranscript")!.requestId,
        sessionId: "child",
        parentSessionId: "parent",
        events: [{ type: "text_delta", text: "old text" }],
        control: { attempt, canGuide: true },
      });
      await act(async () => {
        ws.message(reply());
        await flushMicrotasks();
        agents().refresh();
        await flushMicrotasks();
      });
      expect(agents().view).toMatchObject({ control: { attempt } });
      await act(async () => {
        ws.message({
          type: "session.subagents.ok",
          requestId: sent().findLast((e) => e.type === "session.subagents")!.requestId,
          sessionId: "parent",
          error: "denied",
          agents: [],
        });
        ws.message(reply());
        await flushMicrotasks();
      });
      expect(agents().view).toMatchObject({ transcript: undefined, control: undefined });
      expect(agents().act(attempt, "stop")).toBe(false);
      expect(agents().act(attempt, "guide", "old")).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test.each(["catalog", "transcript"])(
    "a refused %s retires the pending child action before a late acknowledgement",
    async (source) => {
      const { hook, ws, sent } = await parentWithChild();
      try {
        const agents = () => hook.result.current.subagents!;
        const attempt = "f5f38948-7855-47ac-9b65-a4d7b5c5f19d";
        await act(async () => {
          agents().open("parent", "child");
          await flushMicrotasks();
          ws.message({
            type: "session.subagentTranscript.ok",
            parentSessionId: "parent",
            sessionId: "child",
            requestId: sent().findLast((e) => e.type === "session.subagentTranscript")!.requestId,
            events: [],
            control: { attempt, canGuide: true },
          });
          await flushMicrotasks();
          expect(agents().act(attempt, "stop")).toBe(true);
          await flushMicrotasks();
        });
        expect(agents().view).toMatchObject({ controlStatus: "pending" });
        await act(async () => {
          agents().refresh();
          await flushMicrotasks();
        });
        const before = sent().length;
        await act(async () => {
          ws.message(
            source === "transcript"
              ? {
                  type: "session.subagentTranscript.ok",
                  parentSessionId: "parent",
                  sessionId: "child",
                  requestId: sent().findLast((e) => e.type === "session.subagentTranscript")!
                    .requestId,
                  events: [],
                  error: "revoked",
                }
              : {
                  type: "session.subagents.ok",
                  requestId: sent().findLast((e) => e.type === "session.subagents")!.requestId,
                  sessionId: "parent",
                  agents: [],
                  error: "revoked",
                },
          );
          ws.message({
            type: "session.subagentControl.ok",
            parentSessionId: "parent",
            sessionId: "child",
            requestId: sent().findLast((e) => e.type === "session.subagentControl")!.requestId,
            status: "stopping",
          });
          // Retired slots must not match an empty or omitted request identity.
          ws.message({
            type: "session.subagentTranscript.ok",
            parentSessionId: "parent",
            sessionId: "child",
            requestId: "",
            events: [],
            control: { attempt, canGuide: true },
          });
          ws.message({
            type: "session.subagentControl.ok",
            parentSessionId: "parent",
            sessionId: "child",
            status: "stopping",
          });
          await flushMicrotasks();
        });
        expect(sent().slice(before)).toEqual([]);
        expect(agents().view).toMatchObject({
          pendingControl: undefined,
          control: undefined,
          controlNotice: undefined,
          controlStatus: undefined,
          transcriptError: "revoked",
        });
      } finally {
        await hook.unmount();
      }
    },
  );

  test("child controls track the current attempt and wait for its own acknowledgement", async () => {
    const { hook, ws, sent } = await parentWithChild();
    try {
      const agents = () => hook.result.current.subagents!;
      await act(async () => {
        agents().open("parent", "child");
        await flushMicrotasks();
      });
      const tx = sent().findLast((event) => event.type === "session.subagentTranscript")!;
      const attempt = "f5f38948-7855-47ac-9b65-a4d7b5c5f19d";
      await act(async () => {
        ws.message({
          type: "session.subagentTranscript.ok",
          parentSessionId: "parent",
          sessionId: "child",
          requestId: tx.requestId,
          events: [],
          control: { attempt, canGuide: true },
        });
        await flushMicrotasks();
        expect(agents().act("other-attempt", "stop")).toBe(false);
        expect(agents().act(attempt, "guide", "Use the index")).toBe(true);
        expect(agents().act(attempt, "stop")).toBe(false);
        await flushMicrotasks();
      });
      const actions = sent().filter((event) => event.type === "session.subagentControl");
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        action: "guide",
        attempt,
        parentSessionId: "parent",
        sessionId: "child",
        prompt: "Use the index",
      });
      const receipt = {
        type: "session.subagentControl.ok",
        requestId: actions[0]!.requestId,
        parentSessionId: "parent",
        sessionId: "child",
        status: "queued",
      };
      await act(async () => {
        ws.message({ ...receipt, sessionId: "other" });
        await flushMicrotasks();
      });
      expect(agents().view).toMatchObject({ pendingControl: actions[0]!.requestId });
      await act(async () => {
        ws.message(receipt);
        await flushMicrotasks();
      });
      expect(agents().view).toMatchObject({
        pendingControl: undefined,
        controlStatus: "queued",
        controlNotice: expect.stringContaining("引导已提交"),
      });
    } finally {
      await hook.unmount();
    }
  });

  test("child output stays out of the parent feed; the row opens a read-only child view and back returns", async () => {
    const { hook, ws, sent } = await parentWithChild();
    try {
      const items = hook.result.current.chat.items;
      expect(items.filter((item) => item.kind !== "subagent").map((item) => item.kind)).toEqual([
        "assistant",
      ]);
      expect(items.find((item) => item.kind === "subagent")).toMatchObject({
        agentId: "child",
        status: "running",
        toolCount: 1,
      });

      await act(async () => {
        hook.result.current.subagents!.open("parent", "child");
        await flushMicrotasks();
      });
      const list = sent().findLast((event) => event.type === "session.subagents");
      const detail = sent().findLast((event) => event.type === "session.subagentTranscript");
      expect(list).toMatchObject({ sessionId: "parent" });
      expect(detail).toMatchObject({ parentSessionId: "parent", sessionId: "child" });
      await act(async () => {
        ws.message({
          type: "session.subagents.ok",
          requestId: list.requestId,
          sessionId: "parent",
          agents: [{ sessionId: "child", title: "Explorer", status: "active" }],
        });
        // A stale reply for an older request is ignored.
        ws.message({
          type: "session.subagentTranscript.ok",
          requestId: "old",
          parentSessionId: "parent",
          sessionId: "child",
          events: [{ type: "text_delta", text: "stale" }],
        });
        ws.message({
          type: "session.subagentTranscript.ok",
          requestId: detail.requestId,
          parentSessionId: "parent",
          sessionId: "child",
          events: [
            { type: "stream_request_start", messageId: "c" },
            { type: "text_delta", text: "child prose" },
            { type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } },
          ],
        });
        await flushMicrotasks();
      });
      const view = hook.result.current.subagents!.view;
      expect(view).toMatchObject({
        kind: "session",
        parentSessionId: "parent",
        selectedId: "child",
      });
      expect(view?.kind === "session" && view.transcript?.items.map((item) => item.kind)).toEqual([
        "assistant",
        "tool",
      ]);

      await act(async () => {
        hook.result.current.subagents!.back();
        await flushMicrotasks();
      });
      const listView = hook.result.current.subagents!.view;
      expect(listView?.kind === "session" && listView.selectedId).toBeUndefined();
      expect(
        listView?.kind === "session" && listView.catalog.map((agent) => agent.sessionId),
      ).toEqual(["child"]);
      await act(async () => {
        hook.result.current.subagents!.back();
        await flushMicrotasks();
      });
      expect(hook.result.current.subagents!.view).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });
});

test("an external Goal consent reaches the native workbench on its selected connection", async () => {
  setupBrowser();
  const hook = await renderHook(() =>
    useRemoteApp({ sessionCatalog: "all", externalGoalConsent: true }),
  );
  const ws = FakeWebSocket.instances[0]!;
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
      ws.message({ type: "auth.ok", capabilities: { externalGoalConsent: 1 } });
      await flushMicrotasks();
      hook.result.current.selectSession("codex-fixture");
      const selection = ws.sent
        .map((line) => JSON.parse(line))
        .findLast((event) => event.type === "session.select");
      selectionId = selection?.goalConsentId;
      ws.message({
        type: "session.history.ok",
        sessionId: "codex-fixture",
        events: [],
      });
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
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", capabilities: capable ? { goalControls: 1 } : {} });
      await flushMicrotasks();
      hook.result.current.app.selectSession("goal-session");
      await flushMicrotasks();
      ws.message({ type: "session.history.ok", sessionId: "goal-session", events: [] });
      await flushMicrotasks();
    });
    return { hook, ws, sent };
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
    const { hook, ws, sent } = await goalFixture();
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
        const request = sent().findLast((e) => e.type === "goal.clear");
        expect(request).toMatchObject({ expectedGoalId: "original", expectedRevision: 8 });
        ws.message({
          method: "agent/streamEvent",
          params: {
            sessionId: "goal-session",
            event: {
              type: "goal_set",
              objective: "replacement",
              goalId: "replacement",
              revision: 1,
            },
          },
        });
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

  test("a same-batch replacement fences an older snapshot and reconnect reloads durable Goal state", async () => {
    const { hook, ws, sent } = await goalFixture();
    try {
      const first = sent().findLast((e) => e.type === "goal.get");
      await act(async () => {
        ws.message({
          method: "agent/streamEvent",
          params: {
            sessionId: "goal-session",
            event: {
              type: "goal_set",
              objective: "replacement",
              goalId: "replacement",
              revision: 1,
            },
          },
        });
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: first.requestId,
          ok: true,
          goal: { objective: "old", goalId: "old", revision: 7, paused: true },
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.app.chat.goalId).toBe("replacement");
      await act(async () => {
        ws.message({ type: "auth.ok", capabilities: { goalControls: 1 } });
        await flushMicrotasks();
      });
      const second = sent().findLast((e) => e.type === "goal.get");
      expect(second.requestId).not.toBe(first.requestId);
      await act(async () => {
        ws.message({
          type: "goal.state",
          sessionId: "goal-session",
          requestId: second.requestId,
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

  test("old peer rejects idle resume clearly but keeps running extension and clear acknowledgments usable", async () => {
    const { hook, ws, sent } = await goalFixture(false);
    try {
      await act(async () => {
        hook.result.current.app.extendGoal("goal-session");
        await flushMicrotasks();
      });
      expect(hook.result.current.app.notice).toContain("不支持恢复目标");
      expect(sent().some((e) => e.type === "goal.update")).toBe(false);
      await act(async () => {
        ws.message({
          method: "agent/streamEvent",
          params: {
            sessionId: "goal-session",
            event: { type: "stream_request_start", sessionId: "goal-session" },
          },
        });
        await flushMicrotasks();
      });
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
    // No CLI transcript exists yet: the room log is the whole feed.
    expect(sent().some((event) => event.type === "ccRoom.subscribeTranscript")).toBe(false);
    expect(sent()).toContainEqual(
      expect.objectContaining({ type: "room.history", roomId: "mine", page: true }),
    );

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

  test("a refreshed first page drops a stale badge from a row kept from a later page", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp({ sessionCatalog: "all" }));
    const ws = FakeWebSocket.instances[0]!;
    const latest = () =>
      ws.sent
        .map((sent) => JSON.parse(sent))
        .filter((event) => event.type === "session.list")
        .at(-1)!;
    const row = (id: string, awaitingApproval?: boolean) => ({
      id,
      cwd: "/a",
      title: id,
      updatedAt: 1,
      ...(awaitingApproval ? { awaitingApproval } : {}),
    });
    const badge = (id: string) =>
      hook.result.current.sessions.find((session) => session.id === id)?.awaitingApproval;
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
        ws.message({ type: "room.projects.ok", projects: [{ id: "a", path: "/a", name: "A" }] });
        await flushMicrotasks();
        hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: latest().requestId,
          sessions: [row("new")],
          nextCursor: "page-2",
        });
        await flushMicrotasks();
        hook.result.current.loadMoreSessions!();
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: latest().requestId,
          sessions: [row("old", true)],
          nextCursor: "page-3",
        });
        await flushMicrotasks();
      });
      expect(badge("old")).toBe(true);
      await act(async () => {
        hook.result.current.refreshSessions();
        await flushMicrotasks();
      });
      await act(async () => {
        ws.message({
          type: "session.list.ok",
          requestId: latest().requestId,
          sessions: [row("new")],
          nextCursor: "page-2",
          awaitingApprovalSessionIds: [],
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.sessions.map((session) => session.id)).toEqual(["new", "old"]);
      expect(badge("old")).toBeUndefined();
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

  test("a creation whose socket was replaced while online is asked again and still binds", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteApp());
    const ws = FakeWebSocket.instances[0]!;
    const creates = () =>
      ws.sent.map((line) => JSON.parse(line)).filter((event) => event.type === "session.create");
    try {
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
      });
      await act(async () => {
        hook.result.current.newSession({ projectId: null });
        await flushMicrotasks();
      });
      expect(creates()).toHaveLength(1);
      // A renewed relay socket authenticates without leaving online.
      await act(async () => {
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
      });
      expect(creates()).toHaveLength(2);
      expect(creates()[1]).toEqual(creates()[0]);
      await act(async () => {
        ws.message({
          type: "chat.accepted",
          clientRequestId: creates()[0].clientRequestId,
          sessionId: "created-after-renewal",
          cwd: null,
        });
        await flushMicrotasks();
      });
      expect(hook.result.current.activeSessionId).toBe("created-after-renewal");
      expect(hook.result.current.sessionCreationFailures).toBe(0);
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
