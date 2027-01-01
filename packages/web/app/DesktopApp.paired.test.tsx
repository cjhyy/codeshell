import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { useRemoteApp } from "../src/hooks/useRemoteApp.js";
import { useDesktopController } from "./DesktopApp.js";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { V3Host, v3HostId, v3Revoked, v3Row } from "../src/test-utils/sessionV3Host.js";

// The real paired hook and Desktop controller over a scripted WebSocket.
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, any>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(payload: string) {
    this.sent.push(JSON.parse(payload));
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  message(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const restores: Array<() => void> = [];
function define(target: object, key: PropertyKey, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restores.push(() => {
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  });
}
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  FakeWebSocket.instances = [];
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const hosts = new Map<FakeWebSocket, V3Host>();
/** The Session v3 Host behind one paired socket, which stores parsed frames. */
function hostFor(ws: FakeWebSocket, rows = [v3Row("native")]) {
  const host = new V3Host({
    get sent() {
      return ws.sent.map((frame) => JSON.stringify(frame));
    },
    message: (payload) => ws.message(payload),
  });
  host.projects.push({ projectId: unassignedSessionProject, name: "Unassigned" });
  host.rows = rows;
  hosts.set(ws, host);
  return host;
}
const hostOf = (ws: FakeWebSocket) => hosts.get(ws)!;

async function pairedController(
  options: {
    nativeModelSelection?: boolean;
    fetch?: typeof fetch;
    rows?: ReturnType<typeof v3Row>[];
  } = {},
) {
  ensureMiniDom();
  FakeWebSocket.instances = [];
  hosts.clear();
  const values = new Map([
    ["cs.deviceId", "device-1"],
    ["cs.deviceSecret", "secret-1"],
    ["cs.deviceName", "Phone"],
  ]);
  define(globalThis, "localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  define(globalThis, "WebSocket", FakeWebSocket);
  define(window, "location", {
    origin: "http://127.0.0.1:3000",
    search: "",
    pathname: "/mobile",
  });
  define(window, "history", { replaceState() {} });
  const fetch =
    options.fetch ??
    (async () => {
      throw new Error("paired send tests make no HTTP requests");
    });
  define(window, "fetch", fetch);
  if (options.fetch) define(globalThis, "fetch", options.fetch);
  const session = options.fetch
    ? { id: "paired", username: "owned", deviceName: "Phone" }
    : undefined;
  const hook = await renderHook(() => {
    const app = useRemoteApp({});
    return {
      app,
      controller: useDesktopController(app, session, () => {}),
    };
  });
  const online = async (
    prepare?: (host: V3Host) => void,
    capabilities: object = options.nativeModelSelection ? { nativeModelSelection: 1 } : {},
  ) => {
    const ws = FakeWebSocket.instances.at(-1)!;
    const host = hostFor(ws, options.rows);
    prepare?.(host);
    await act(async () => {
      ws.open();
      ws.message({
        type: "auth.ok",
        device: { id: "device-1", name: "Phone" },
        sessionReadHostId: v3HostId,
        workAttachmentUploads: 1,
        capabilities,
      });
      await host.drain(settle);
    });
    return ws;
  };
  const ws = await online();
  await act(async () => {
    hook.result.current.app.selectSession("native");
    await hostOf(ws).drain(settle);
  });
  expect(hook.result.current.app.workSessionRead.selection?.phase).toBe("ready");
  return { hook, ws, online };
}

const submitMethod = "session-v2/sessions/submitInput";
const receiptMethod = "session-v2/sessions/getInputReceipt";
const submits = (ws: FakeWebSocket) => hostOf(ws).reads(submitMethod);
const acceptedReceipt = (params: any) => ({
  result: { receipt: { ...V3Host.scope(params), status: "accepted", turnId: "turn" } },
});

const chatSends = (ws: FakeWebSocket) => ws.sent.filter((frame) => frame.type === "chat.send");

test("a retry after a lost acceptance reuses the original intent ID", async () => {
  const { hook, ws, online } = await pairedController();
  try {
    delete hostOf(ws).answers[submitMethod];
    await act(async () => {
      hook.result.current.controller.setDraft("execute task once");
    });
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await hostOf(ws).drain(settle);
    });
    const [first] = submits(ws);
    // The Host may have admitted the task; the connection drops before its receipt.
    await act(async () => {
      ws.close();
      await settle();
    });
    expect(hook.result.current.controller.draft).toBe("execute task once");
    expect(hook.result.current.controller.uncertain).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    // The new connection cannot tell yet whether the input arrived.
    const reconnected = await online((host) => delete host.answers[receiptMethod]);
    expect(reconnected).not.toBe(ws);
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await hostOf(reconnected).drain(settle);
    });
    // Only the original intent is asked about; it is never submitted again.
    const asked = hostOf(reconnected).reads(receiptMethod);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((frame) => frame.params.inputId === first!.params.inputId)).toBe(true);
    expect(submits(reconnected)).toHaveLength(0);
  } finally {
    await hook.unmount();
  }
});

test("an accepted receipt of the unconfirmed message clears its draft without resubmitting", async () => {
  const { hook, ws, online } = await pairedController();
  try {
    delete hostOf(ws).answers[submitMethod];
    await act(async () => {
      hook.result.current.controller.setDraft("execute task once");
    });
    await act(async () => {
      hook.result.current.controller.send();
      await hostOf(ws).drain(settle);
    });
    const [first] = submits(ws);
    await act(async () => {
      ws.close();
      await settle();
    });
    expect(hook.result.current.controller.uncertain).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    // The reconnected Host's receipt says the input was accepted.
    const reconnected = await online();
    // Sending the restored draft again only asks for that receipt.
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await hostOf(reconnected).drain(settle);
    });
    expect(hostOf(reconnected).reads(receiptMethod).at(-1)!.params.inputId).toBe(
      first!.params.inputId,
    );
    expect(hook.result.current.controller.uncertain).toBe(false);
    expect(hook.result.current.controller.draft).toBe("");
    expect(submits(reconnected)).toHaveLength(0);
  } finally {
    await hook.unmount();
  }
});

test("an explicit rejection keeps the task and a follow-up typed meanwhile", async () => {
  const { hook, ws } = await pairedController();
  try {
    delete hostOf(ws).answers[submitMethod];
    await act(async () => {
      hook.result.current.controller.setDraft("Original long task");
    });
    await act(async () => {
      hook.result.current.controller.send();
      await hostOf(ws).drain(settle);
    });
    await act(async () => {
      hook.result.current.controller.setDraft("Follow-up question");
    });
    const [sent] = submits(ws);
    await act(async () => {
      hostOf(ws).reply(sent!, {
        result: {
          receipt: {
            ...V3Host.scope(sent!.params),
            status: "rejected",
            message: "Configuration is being updated",
          },
        },
      });
      await hostOf(ws).drain(settle);
    });
    expect(hook.result.current.controller.draft).toBe("Original long task\n\nFollow-up question");
    expect(hook.result.current.controller.uncertain).toBe(false);
    expect(hook.result.current.controller.error).toContain("Configuration is being updated");
    expect(hook.result.current.controller.error).toContain("之后输入的内容也已保留");
  } finally {
    await hook.unmount();
  }
});

test("background activity before a new session is confirmed cannot take its draft", async () => {
  const { hook, ws } = await pairedController({
    rows: [v3Row("native"), v3Row("unrelated-background", { lastActivityAt: 10 })],
  });
  try {
    await act(async () => {
      hook.result.current.controller.newSession();
      await flushMicrotasks();
    });
    const creation = ws.sent.find((frame) => frame.type === "session.create")!;
    await act(async () => {
      hook.result.current.controller.setDraft("task for the new session");
    });
    // Another Session's activity arrives through the directory meanwhile.
    const host = hostOf(ws);
    host.rows = host.rows.map((row) =>
      row.sessionId === "unrelated-background" ? { ...row, lastActivityAt: 20 } : row,
    );
    await act(async () => {
      hook.result.current.app.refreshSessions();
      await host.drain(settle);
    });
    expect(hook.result.current.app.activeSessionId).not.toBe("unrelated-background");
    expect(hook.result.current.controller.draft).toBe("task for the new session");
    await act(async () => {
      ws.message({
        type: "chat.accepted",
        clientRequestId: creation.clientRequestId,
        sessionId: "actually-created",
        projectId: null,
        cwd: null,
      });
      await host.drain(settle);
    });
    expect(hook.result.current.controller.activeId).toBe("actually-created");
    expect(hook.result.current.controller.draft).toBe("task for the new session");
    expect(hook.result.current.app.unreadSessionIds.has("unrelated-background")).toBe(true);
  } finally {
    await hook.unmount();
  }
});

test.each([
  ["the computer has no record of it", () => v3Revoked()],
  ["its outcome is unknown", (params: object) => ({ result: { ...params, status: "unknown" } })],
])(
  "a new session's lost first message can be sent from the page when %s",
  async (_name, receipt) => {
    const { hook, ws, online } = await pairedController();
    const controller = () => hook.result.current.controller;
    const created = (socket: FakeWebSocket, sessionId: string) =>
      act(async () => {
        socket.message({
          type: "chat.accepted",
          clientRequestId: socket.sent.findLast((frame) => frame.type === "session.create")!
            .clientRequestId,
          sessionId,
          projectId: null,
          cwd: null,
        });
        await hostOf(socket).drain(settle);
      });
    try {
      await act(async () => {
        controller().newSession();
        await flushMicrotasks();
      });
      await created(ws, "first-session");
      delete hostOf(ws).answers[submitMethod];
      await act(async () => controller().setDraft("first message"));
      await act(async () => {
        expect(controller().send()).toBe(true);
        await hostOf(ws).drain(settle);
      });
      const [first] = submits(ws);
      await act(async () => {
        ws.close();
        window.dispatchEvent(new Event("online"));
        await settle();
      });
      const next = await online((host) => (host.answers[receiptMethod] = receipt), {
        sessionReplacement: 1,
      });
      const creations = () => next.sent.filter((frame) => frame.type === "session.create");
      expect(controller().draft).toBe("first message");
      if (!creations().length) {
        expect(controller().error).toContain("可能会重复");
        const picker = (controller().modelSelector as any).props;
        expect(picker.disabled).toBe(false);
        await act(async () => {
          picker.onRetryCreation();
          await hostOf(next).drain(settle);
        });
      }
      expect(creations()).toHaveLength(1);
      await created(next, "second-session");
      expect([controller().activeId, controller().draft, controller().uncertain]).toEqual([
        "second-session",
        "first message",
        false,
      ]);
      expect(submits(next)).toEqual([]);
      await act(async () => {
        expect(controller().send()).toBe(true);
        await hostOf(next).drain(settle);
      });
      expect(submits(next).map(({ params }) => [params.sessionId, params.input.text])).toEqual([
        ["second-session", "first message"],
      ]);
      expect(submits(next)[0]!.params.inputId).not.toBe(first!.params.inputId);
    } finally {
      await hook.unmount();
    }
  },
);

test("creating a session while offline changes nothing instead of losing the request", async () => {
  const { hook, ws, online } = await pairedController();
  try {
    await act(async () => {
      ws.close();
      await flushMicrotasks();
    });
    expect(hook.result.current.app.status).toBe("offline");
    await act(async () => {
      hook.result.current.controller.newSession();
      await flushMicrotasks();
    });
    expect(hook.result.current.app.activeSessionId).toBe("native");
    expect(hook.result.current.controller.activeId).toBe("native");
    expect(hook.result.current.controller.error).toContain("重新连接");
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const reconnected = await online();
    expect(ws.sent.some((frame) => frame.type === "session.create")).toBe(false);
    expect(reconnected.sent.some((frame) => frame.type === "session.create")).toBe(false);
  } finally {
    await hook.unmount();
  }
});

test("a disconnect cancels a started image upload so text can be sent after reconnecting", async () => {
  const { hook, ws, online } = await pairedController();
  const puts: Array<{ url: string; signal?: AbortSignal | null }> = [];
  define(window, "fetch", (url: string, init?: RequestInit) => {
    puts.push({ url, signal: init?.signal });
    // A stalled network: the request settles only if it is aborted.
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });
  });
  try {
    await act(async () => {
      hook.result.current.controller.setDraft("photo task");
      hook.result.current.controller.addFiles([
        new File([new Uint8Array(300 * 1024)], "large.png", { type: "image/png" }),
      ] as unknown as FileList);
    });
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      for (let i = 0; i < 4; i++) await flushMicrotasks();
    });
    // The Host issues the upload target for this input; the PUT then stalls.
    await act(async () => hostOf(ws).drain(settle));
    expect(puts).toHaveLength(1);
    expect(puts[0]!.url).toContain("/api/mobile/uploads/");
    await act(async () => {
      ws.close();
      for (let i = 0; i < 4; i++) await flushMicrotasks();
    });
    expect(puts[0]!.signal?.aborted).toBe(true);
    expect(hook.result.current.controller.uploadBusy).toBe(false);
    expect(hook.result.current.controller.draft).toBe("photo task");
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const reconnected = await online();
    await act(async () => {
      for (const file of hook.result.current.controller.files)
        hook.result.current.controller.removeFile(file.id);
      hook.result.current.controller.setDraft("independent text");
    });
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await flushMicrotasks();
    });
    await act(async () => hostOf(reconnected).drain(settle));
    const [sent] = submits(reconnected);
    expect(sent!.params.input).toMatchObject({ text: "independent text", attachments: [] });
  } finally {
    await hook.unmount();
  }
});

test("paired external selection sends its model with the input and keeps the Session bound after acceptance", async () => {
  const { hook, ws } = await pairedController();
  try {
    expect(ws.sent.some((event) => event.type === "runtime.models")).toBe(true);
    // The selected Session is open through v3 before any model change or input.
    expect(hook.result.current.app.workSessionRead.selection?.phase).toBe("ready");
    expect(hook.result.current.controller.sessionFeed?.phase).not.toMatch(/loading|failed/);
    expect(submits(ws)).toHaveLength(0);
    await act(async () => {
      ws.message({
        type: "runtime.models.ok",
        models: [
          {
            key: "codex/fixture",
            label: "Codex Fixture",
            provider: "codex",
            kind: "codex",
            maxContextTokens: 1000,
          },
        ],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      (hook.result.current.controller.modelSelector as any).props.onChange("codex/fixture");
      hook.result.current.controller.setDraft("external task");
    });
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await hostOf(ws).drain(settle);
    });
    expect(submits(ws)).toHaveLength(1);
    expect(submits(ws)[0]!.params).toMatchObject({ sessionId: "native" });
    expect(submits(ws)[0]!.params.input).toMatchObject({
      text: "external task",
      modelKey: "codex/fixture",
    });
    expect(chatSends(ws)).toHaveLength(0);
    expect(hook.result.current.controller.draft).toBe("");
    expect(hook.result.current.app.activeSessionId).toBe("native");
    expect(hook.result.current.app.workSessionRead.selection?.sessionId).toBe("native");
  } finally {
    await hook.unmount();
  }
});

const settingsMethod = "session-v2/sessions/updateSettings";
const codexModels = (...names: string[]) => ({
  type: "runtime.models.ok",
  models: names.map((name) => ({
    key: "codex/" + name,
    label: name,
    provider: "codex",
    kind: "codex",
    maxContextTokens: 1000,
  })),
});
/** A paired page on a Session that runs codex/one, over a Host that stores its model. */
async function storedModel() {
  const settings = { model: "codex/one" };
  const row = v3Row("native", { runtime: "codex", settings, effective: settings });
  const { hook, ws } = await pairedController({ rows: [row] });
  const host = hostOf(ws);
  const change = (model: string) => {
    host.rows = [{ ...row, settings: { model }, effective: { model } }];
  };
  await act(async () => {
    ws.message(codexModels("one", "two", "three"));
    await flushMicrotasks();
  });
  const pick = (key: string) =>
    act(async () => (hook.result.current.controller.modelSelector as any).props.onChange(key));
  const send = async (text: string) => {
    await act(async () => hook.result.current.controller.setDraft(text));
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await host.drain(settle);
    });
  };
  return { hook, ws, host, change, pick, send };
}

test("switching the model writes it to the Session first, so its message is not refused", async () => {
  const { hook, ws, host, pick, send } = await storedModel();
  try {
    await pick("codex/two");
    expect(host.reads(settingsMethod)).toHaveLength(0);
    await send("with two");
    expect(host.reads(settingsMethod).map((f) => [f.params.model, f.params.effort])).toEqual([
      ["codex/two", null],
    ]);
    const order = host.reads().map((frame) => frame.method);
    expect(order.indexOf(settingsMethod)).toBeLessThan(order.indexOf(submitMethod));
    expect(submits(ws)[0]!.params.input).toMatchObject({ text: "with two", modelKey: "codex/two" });
    expect(hook.result.current.controller.draft).toBe("");
  } finally {
    await hook.unmount();
  }
});

test("an ordinary message leaves the model to the Host, also after it changed elsewhere", async () => {
  const { hook, ws, host, change, pick, send } = await storedModel();
  try {
    change("codex/three");
    await send("ordinary");
    expect(submits(ws)[0]!.params.input).not.toHaveProperty("modelKey");
    await pick("codex/two");
    await send("picked");
    change("codex/one");
    // The pick was used up. It does not come back with the next message.
    await send("next");
    expect(submits(ws)[2]!.params.input).not.toHaveProperty("modelKey");
    expect(host.reads(settingsMethod)).toHaveLength(1);
  } finally {
    await hook.unmount();
  }
});

test("a pick over a model somebody else changed is not sent and keeps the draft", async () => {
  const { hook, ws, host, change, pick, send } = await storedModel();
  try {
    await pick("codex/two");
    change("codex/three");
    await send("keep me");
    expect(host.reads(settingsMethod)).toHaveLength(0);
    expect(submits(ws)).toHaveLength(0);
    expect(hook.result.current.controller.draft).toBe("keep me");
    expect(hook.result.current.controller.error).toContain("three");
  } finally {
    await hook.unmount();
  }
});

test("an accepted native choice survives actual worker persistence and a fresh phone connection", async () => {
  const { installFixtureNetworkGuard } = await import("../../../tests/helpers/network-fixture.js");
  const network = installFixtureNetworkGuard();
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "paired-native-model-"));
  let hook: Awaited<ReturnType<typeof pairedController>>["hook"] | undefined;
  let manager: { closeAllAsync(): Promise<void> } | undefined;
  let restoreProvider: (() => void) | undefined;
  try {
    // Guard before evaluating the real producer. Only the registered fixture client below
    // can return model output; no tool, provider credential or live socket is used.
    const { Engine } = await import("../../core/src/engine/engine.js");
    const { AgentServer } = await import("../../core/src/protocol/server.js");
    const { ChatSessionManager } = await import("../../core/src/protocol/chat-session-manager.js");
    const { createHubConfiguration } = await import("../../server/src/hub/configuration.js");
    const { listDiskSessions } = await import("../../server/src/sessions-service.js");
    const { dispatchMobileChatTurn } =
      await import("../../server/src/mobile-remote/mobile-chat-turn.js");
    const { prepareMobileNativeModel } =
      await import("../../desktop/src/main/mobile-remote/native-model.js");
    mkdirSync(join(dir, ".code-shell"));
    writeFileSync(
      join(dir, ".code-shell", "settings.json"),
      JSON.stringify({
        credentials: [{ id: "owned", catalogId: "openai", apiKey: "owned-fixture-not-a-secret" }],
        modelConnections: [
          {
            id: "phone-connection",
            credentialId: "owned",
            catalogId: "openai",
            tag: "text",
            model: "codex/owned-native-custom",
            baseUrl: "http://owned-model.invalid/v1",
          },
        ],
        defaults: { text: "phone-connection" },
      }),
    );
    const snapshot = createHubConfiguration({ cwd: dir }).snapshot();
    const requests: Array<{ url: string; model: unknown }> = [];
    const { LLMClientBase } = await import("../../core/src/llm/client-base.js");
    const { PROVIDER_REGISTRY, registerProvider } =
      await import("../../core/src/llm/client-factory.js");
    const previousProvider = PROVIDER_REGISTRY.get("openai");
    restoreProvider = () => {
      if (previousProvider) PROVIDER_REGISTRY.set("openai", previousProvider);
      else PROVIDER_REGISTRY.delete("openai");
    };
    class OwnedClient extends LLMClientBase {
      protected initClient() {}
      async createMessage(options: import("../../core/src/llm/types.js").CreateMessageOptions) {
        if (this.config.baseUrl !== "http://owned-model.invalid/v1")
          throw new Error("non-owned model configuration denied");
        if (options.requestVisible !== false)
          requests.push({ url: this.config.baseUrl, model: this.model });
        const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
        this.recordUsage(usage, options);
        return { text: "owned answer", toolCalls: [], stopReason: "stop" as const, usage };
      }
    }
    registerProvider("openai", OwnedClient);
    const engine = new Engine({
      llm: {
        provider: "openai",
        model: "initial",
        apiKey: "owned-fixture-not-a-secret",
        baseUrl: "http://owned-model.invalid/v1",
      },
      cwd: dir,
      origin: "desktop",
      sessionStorageDir: join(dir, "sessions"),
      settingsScope: "isolated",
      headless: true,
      enabledBuiltinTools: [],
      maxTurns: 2,
    });
    (engine as any).hooks.clear();
    manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const outbound: any[] = [];
    const listeners = new Set<(line: string) => void>();
    let deliver!: (message: unknown) => void;
    new AgentServer({
      chatManager: manager as InstanceType<typeof ChatSessionManager>,
      transport: {
        send(message) {
          outbound.push(message);
          for (const listener of listeners) listener(JSON.stringify(message));
        },
        onMessage(callback) {
          deliver = callback;
        },
        close() {},
      },
    });
    const bridge = {
      subscribeOutbound(listener: (line: string) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      injectWorkerMessage(line: string) {
        deliver(JSON.parse(line));
      },
    };
    deliver({
      jsonrpc: "2.0",
      id: "owned-initial-run",
      method: "agent/run",
      params: {
        sessionId: "native",
        cwd: dir,
        task: "owned previous input",
        clientMessageId: "owned-initial-input",
      },
    });
    const seedDeadline = Date.now() + 5000;
    while (
      !outbound.some((message) => message.id === "owned-initial-run") &&
      Date.now() < seedDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(outbound.find((message) => message.id === "owned-initial-run")?.result?.reason).toBe(
      "completed",
    );
    const statePath = join(dir, "sessions", "native", "state.json");
    expect(JSON.parse(readFileSync(statePath, "utf8")).model).toBe("initial");
    const initialRequestCount = requests.length;
    expect(initialRequestCount).toBe(1);
    const browserFetch = (async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.origin !== "http://127.0.0.1:3000" || url.pathname !== "/api/v1/configuration")
        throw new Error("non-owned browser request denied");
      return Response.json(snapshot);
    }) as typeof fetch;
    const paired = await pairedController({
      nativeModelSelection: true,
      fetch: browserFetch,
      rows: [v3Row("native", { root: dir })],
    });
    hook = paired.hook;
    await act(async () => {
      hook!.result.current.controller.setDraft("owned native request");
      await flushMicrotasks();
    });
    const picker = () => (hook!.result.current.controller.modelSelector as any).props;
    await act(async () => picker().onChange("native:phone-connection"));
    expect(submits(paired.ws)).toHaveLength(0);
    expect(requests).toHaveLength(initialRequestCount);
    expect(hook.result.current.app.permissionMode).toBe("default");
    // The Host holds its receipt until the worker has admitted the turn below.
    delete hostOf(paired.ws).answers[submitMethod];
    await act(async () => {
      expect(hook!.result.current.controller.send()).toBe(true);
      await hostOf(paired.ws).drain(settle);
    });
    const frame = submits(paired.ws).at(-1)!;
    const intent = {
      ...frame.params.input,
      sessionId: frame.params.sessionId,
      clientMessageId: frame.params.inputId,
    };
    expect(intent).toMatchObject({
      nativeConnectionId: "phone-connection",
      permissionMode: "default",
      sessionId: "native",
    });
    const selected = prepareMobileNativeModel("native", intent.nativeConnectionId, {
      cwd: dir,
      assertCurrent() {},
    } as never);
    const accepted = await dispatchMobileChatTurn({
      deviceId: "device-1",
      sessionId: "native",
      fallbackCwd: dir,
      text: intent.text,
      clientMessageId: intent.clientMessageId,
      permissionMode: intent.permissionMode,
      configuredModel: selected.configuredModel,
      runId: "owned-native-run",
      bridge,
      meta: { origin: "mobile", producer: "owned-native-model-fixture" },
      uploads: {
        claim: async () => {
          throw new Error("no attachments in fixture");
        },
        release: async () => {},
        finalize: async () => {},
      },
      resolveWorkspace: async () => {
        selected.assertCurrent();
        return dir;
      },
    });
    expect(accepted.ok).toBe(true);
    await act(async () => {
      hostOf(paired.ws).reply(frame, acceptedReceipt(frame.params));
      await hostOf(paired.ws).drain(settle);
    });
    expect(hook.result.current.controller.draft).toBe("");
    // Acceptance alone does not claim an executed model. Wait for the real
    // Engine's final state and use the same fresh disk catalog as Main.
    const deadline = Date.now() + 5000;
    while (!outbound.some((message) => message.id === "owned-native-run") && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    if (
      outbound.find((message) => message.id === "owned-native-run")?.result?.reason !== "completed"
    )
      console.error("owned native fixture", {
        requests,
        errors: outbound
          .filter((message) => /error/i.test(message.params?.event?.type ?? ""))
          .map((message) => ({
            type: message.params.event.type,
            error: message.params.event.error,
          })),
      });
    expect(outbound.find((message) => message.id === "owned-native-run")?.result).toMatchObject({
      reason: "completed",
    });
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    expect({
      provider: state.provider,
      model: state.model,
      modelConnectionId: state.modelConnectionId,
    }).toEqual({
      provider: "openai",
      model: "codex/owned-native-custom",
      modelConnectionId: "phone-connection",
    });
    expect(requests).toHaveLength(initialRequestCount + 1);
    expect(requests.at(-1)?.model).toBe(state.model);
    const beforeReconnect = requests.length;
    await act(async () => {
      paired.ws.close();
      await flushMicrotasks();
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const page = await listDiskSessions({ limit: 100 }, join(dir, "sessions"));
    expect(page.sessions).toHaveLength(1);
    // A fresh phone connection reads the Host's directory, whose row reports
    // the model the worker persisted.
    const fresh = await paired.online((host) => {
      host.rows = [v3Row("native", { root: dir, effective: { model: state.model } })];
    });
    await act(async () => hostOf(fresh).drain(settle));
    expect(hook.result.current.controller.navigationSessions[0]?.sessionId).toBe("native");
    expect(hook.result.current.app.sessions[0]).toMatchObject({ model: state.model });
    expect(picker().value).toBe("session:current-native");
    expect(picker().currentNativeLabel).toBe("codex/owned-native-custom");
    expect(submits(fresh)).toHaveLength(0);
    expect(requests).toHaveLength(beforeReconnect);
  } finally {
    await hook?.unmount();
    await manager?.closeAllAsync();
    restoreProvider?.();
    for (const restore of restores.splice(0).reverse()) restore();
    network.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lost reply keeps the original input separate from follow-up typing", async () => {
  const { hook, ws, online } = await pairedController();
  try {
    delete hostOf(ws).answers[submitMethod];
    await act(async () => {
      hook.result.current.controller.setDraft("first task");
    });
    await act(async () => {
      hook.result.current.controller.send();
      await hostOf(ws).drain(settle);
    });
    const [first] = submits(ws);
    await act(async () => {
      hook.result.current.controller.setDraft("next task");
    });
    await act(async () => {
      ws.close();
      await settle();
    });
    expect(hook.result.current.controller.draft).toBe("next task");
    expect(hook.result.current.controller.uncertain).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    const reconnected = await online();
    await act(async () => {
      expect(hook.result.current.controller.send()).toBe(true);
      await hostOf(reconnected).drain(settle);
    });
    expect(hostOf(reconnected).reads(receiptMethod).at(-1)!.params.inputId).toBe(
      first!.params.inputId,
    );
    expect(submits(reconnected)).toHaveLength(0);
    expect(hook.result.current.controller.draft).toBe("next task");
    expect(hook.result.current.controller.uncertain).toBe(false);
  } finally {
    await hook.unmount();
  }
});
