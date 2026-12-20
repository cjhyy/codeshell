import type { MobileClientEvent, MobileServerEvent, StreamEvent } from "@cjhyy/code-shell-core";
import {
  isSessionSubscriptionMethod,
  type MobileSessionReadReply,
  type SessionInput,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionLiveConnection } from "@cjhyy/code-shell-host/session-v2";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import type { SessionTransport, Receiver } from "@cjhyy/code-shell-session-client";
import type { DesktopHostServer } from "../../packages/desktop/src/main/desktop-host/server.js";
import type {
  SessionReadAuthority,
  sessionV2Methods,
} from "../../packages/desktop/src/main/desktop-host/session-v2-methods.js";

type Methods = ReturnType<typeof sessionV2Methods>;
type Read = Extract<MobileClientEvent, { type: "session.v2.read" }>;
export type PhoneFrame = Extract<
  MobileServerEvent,
  { type: "session.v2.reply" } | { type: "session.v2.notification" }
>;

/**
 * The phone's Session socket in front of a real Desktop v3 Host. Reads go to
 * `mobileRead` with the authority the gateway builds (version 3 after the
 * handshake); session subscriptions go through a `SessionLiveConnection`
 * bound to the Host's live source, as the private live port does. Every
 * frame the Host sends to the phone is recorded in `frames`.
 */
export function phoneSocket(options: {
  methods: Methods;
  hostId: string;
  authority: () => SessionReadAuthority;
  /** Offer session push (subscriptions) to the phone. */
  live?: boolean;
  /** Mobile `submitInput` goes through the gateway's admission; answer it here. */
  submit?: (params: Record<string, unknown>) => MobileSessionReadReply;
}) {
  const { methods, hostId } = options;
  const frames: PhoneFrame[] = [];
  const requests: Read[] = [];
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  let generation = 0;
  let receiver: ((event: MobileServerEvent) => void) | undefined;
  let live: SessionLiveConnection | undefined;
  let online = false;
  const deliver = (gen: number, event: PhoneFrame) => {
    if (gen !== generation || !online) return false;
    frames.push(structuredClone(event));
    receiver?.(structuredClone(event) as MobileServerEvent);
    return true;
  };
  const authority = (extra: Partial<SessionReadAuthority> = {}) => ({
    ...options.authority(),
    ...extra,
  });
  async function answer(gen: number, event: Read): Promise<MobileSessionReadReply> {
    const { method, params } = event;
    if (method === "initialize")
      return methods.mobileRead(
        method,
        params,
        authority({ push: false, sessionPush: !!options.live }),
      );
    if (method === "session-v2/sessions/submitInput" && options.submit)
      return options.submit(params);
    if (isSessionSubscriptionMethod(method)) {
      if (!options.live || !methods.liveSource)
        return { error: { code: -32601, message: "Session push unavailable" } };
      live ??= new SessionLiveConnection({
        hostId,
        source: methods.liveSource,
        remote: true,
        current: () => gen === generation && online,
        read: (p, refresh) => methods.liveRead(authority({ version: 3 }), p, refresh),
        send: (notice) => deliver(gen, { type: "session.v2.notification", ...notice }),
        resync: () =>
          void deliver(gen, {
            type: "session.v2.notification",
            method: "host/streamResync",
            params: {},
          }),
      });
      const reply = await live.request(method, params);
      if ("error" in reply) return reply;
      reply.assertCurrent();
      queueMicrotask(() => reply.delivered());
      return { result: reply.result };
    }
    return methods.mobileRead(method, params, authority({ version: 3 }));
  }
  const send = (event: MobileClientEvent) => {
    if (!online) return false;
    if (event.type !== "session.v2.read") return true;
    requests.push(structuredClone(event));
    const gen = generation;
    const run = () =>
      void answer(gen, event).then((reply) =>
        deliver(gen, {
          type: "session.v2.reply",
          requestId: event.requestId,
          ...reply,
        } as PhoneFrame),
      );
    if (holding.has(event.method)) {
      const list = held.get(event.method) ?? [];
      list.push(run);
      held.set(event.method, list);
    } else queueMicrotask(run);
    return true;
  };
  return {
    frames,
    requests,
    send,
    /** Bind a new socket generation feeding `observe`. */
    open(observe: (event: MobileServerEvent) => unknown) {
      generation++;
      live?.close();
      live = undefined;
      online = true;
      receiver = (event) => void observe(event);
      return send;
    },
    drop() {
      online = false;
      generation++;
      live?.close();
      live = undefined;
    },
    hold(method: string) {
      holding.add(method);
    },
    release(method: string) {
      holding.delete(method);
      const list = held.get(method) ?? [];
      held.delete(method);
      for (const run of list) run();
    },
    methods: () => requests.map((r) => r.method),
  };
}

/** A shared-client transport over a Desktop Host MessagePort, as the renderer uses. */
export function desktopTransport(
  server: DesktopHostServer,
  webContentsId: number,
  generation: number,
) {
  const { port1, port2 } = new MessageChannel();
  server.bind(
    { webContentsId, frameGeneration: generation, frameToken: "fixture", windowKind: "workbench" },
    {
      on(event, listener) {
        port1.addEventListener(event, (e) =>
          listener({ data: "data" in e ? (e as MessageEvent).data : undefined, ports: [] }),
        );
      },
      start: () => port1.start(),
      close: () => port1.close(),
      postMessage: (message) => port1.postMessage(message),
    },
  );
  let next = 0;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  const receivers = new Set<Receiver>();
  port2.onmessage = ({ data }) => {
    if (data && "method" in data && data.id === undefined) {
      for (const r of receivers) r.notice(data);
      return;
    }
    const waiting = pending.get(data.id);
    pending.delete(data.id);
    if (!waiting) return;
    if (data.error) waiting.reject(Object.assign(new Error(data.error.message), data.error));
    else waiting.resolve(data.result);
  };
  const transport: SessionTransport = {
    request(method, params) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        port2.postMessage({ jsonrpc: "2.0", id, method, params });
      });
    },
    listen(receiver) {
      receivers.add(receiver);
      return () => receivers.delete(receiver);
    },
  };
  return {
    transport,
    close() {
      for (const r of [...receivers]) r.disconnected();
      for (const [, waiting] of pending)
        waiting.reject(Object.assign(new Error("closed"), { code: -32000 }));
      pending.clear();
      port1.close();
      port2.close();
    },
  };
}

/** Write one finished turn with a command, an edit and a turn diff to the journal. */
export function workTurn(
  root: string,
  sessionId: string,
  runId: string,
  publish?: (event: StreamEvent & { outputCursor: string }) => void,
) {
  const journal = new SessionOutputJournal(root, sessionId, runId);
  const events: StreamEvent[] = [
    { type: "session_started", sessionId, runId, promptTokens: 0 },
    {
      type: "session_user_message",
      sessionId,
      runId,
      clientMessageId: "ask-" + runId,
      text: "重构 " + runId,
    },
    { type: "thinking_delta", runId, text: "private reasoning " + runId },
    {
      type: "tool_use_start",
      runId,
      toolCall: {
        id: runId + "-bash",
        toolName: "Bash",
        presentation: "commandExecution",
        args: { command: "bun test " + runId },
      },
    },
    {
      type: "tool_result",
      runId,
      result: { id: runId + "-bash", toolName: "Bash", result: "secret output " + runId },
    },
    {
      type: "tool_use_start",
      runId,
      toolCall: {
        id: runId + "-edit",
        toolName: "Edit",
        presentation: "fileChange",
        args: { file_path: "src/" + runId + ".ts", old_string: "old", new_string: "new " + runId },
      },
    },
    {
      type: "tool_result",
      runId,
      result: { id: runId + "-edit", toolName: "Edit", result: "edited " + runId },
    },
    {
      type: "turn_diff",
      runId,
      turnId: runId,
      cwd: "workspace",
      complete: true,
      files: [
        {
          path: "src/" + runId + ".ts",
          status: "modified",
          diff: "@@ -1 +1 @@\n-old\n+new " + runId,
          added: 1,
          removed: 1,
        },
      ],
      trackedPaths: [],
      toolCallIds: [],
      omissions: [],
    } as StreamEvent,
    { type: "text_delta", runId, text: "完成 " + runId },
    { type: "turn_complete", runId, reason: "completed", text: "完成 " + runId },
  ];
  for (const event of events) {
    const outputCursor = journal.append(event);
    publish?.({ ...event, outputCursor } as StreamEvent & { outputCursor: string });
  }
}

export type { SessionInput };
