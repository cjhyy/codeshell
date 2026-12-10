import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  AgentServer,
  ChatSessionManager,
  Engine,
  SessionManager,
  createInProcessTransport,
  type MobileClientEvent,
  type MobileHistoryView,
  type MobileHistoryItem,
  type MobileHistoryDetail,
  type MobileServerEvent,
  type StreamEvent,
} from "@cjhyy/code-shell-core";
import {
  readOutputJournal,
  SessionOutputJournal,
  SessionOutputCoverageStore,
} from "@cjhyy/code-shell-core/internal";
import { initialChatState, reduceStream, transcriptToStreamEvents } from "@cjhyy/code-shell-web";
import { SessionSnapshotStore } from "../SessionSnapshotStore.js";
import { MobileOutputRecovery } from "./output-recovery.js";
import { MobileHistoryViewStore } from "./history-view-store.js";
import {
  CONTEXT_CANARY,
  PUBLIC_PROMPT,
  PUBLIC_ANSWER,
  contextPrivacySession,
} from "../../../../../tests/helpers/context-privacy.js";
import { projectHistoryView, UnsupportedHistoryView } from "./history-view-projection.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function fixture(
  events: StreamEvent[],
  options: {
    noBase?: boolean;
    producer?: boolean;
    legacyText?: string;
    privateContext?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "mobile-history-view-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const manager = new SessionManager(root);
  const session = options.privateContext
    ? contextPrivacySession(root, root, "history").bundle
    : manager.create(root, "fixture", "fixture", "history");
  if (options.legacyText) {
    for (let offset = 0; offset < options.legacyText.length; offset += 500_000)
      session.transcript.append("message", {
        role: "assistant",
        content: [{ type: "text", text: options.legacyText.slice(offset, offset + 500_000) }],
      });
  }
  manager.startSessionRun(session.state, "run");
  const writer = new SessionOutputJournal(
    root,
    "history",
    options.producer ? { kind: "protocol", id: "external-owner" } : "run",
    options.noBase ? undefined : session.transcript.getEvents().at(-1)!.id,
  );
  let chat = initialChatState();
  for (const event of options.noBase
    ? []
    : transcriptToStreamEvents(session.transcript.getEvents()))
    chat = reduceStream(chat, event);
  let outputCursor = "";
  let batch: StreamEvent[] = [];
  const flush = () => {
    if (batch.length) outputCursor = writer.appendBatch(batch).at(-1)!;
    batch = [];
  };
  for (const event of events) {
    chat = reduceStream(chat, event);
    if (Buffer.byteLength(JSON.stringify(event)) > 64 * 1024) {
      flush();
      outputCursor = writer.append(event);
    } else {
      batch.push(event);
      if (batch.length === 16) flush();
    }
  }
  flush();
  const snapshots = new SessionSnapshotStore({
    coverage: new SessionOutputCoverageStore(() => root),
  });
  if (outputCursor)
    snapshots.append("history", { type: "turn_complete", reason: "completed", outputCursor });
  const replies: MobileServerEvent[] = [];
  const state = {
    epoch: undefined as string | undefined,
    owner: 1,
    revision: 1,
    auth: true,
    authority: "mounted-root",
    root,
    beforeAuthority: undefined as undefined | (() => Promise<void>),
  };
  const service = new MobileOutputRecovery({
    root: () => state.root,
    authority: async () => {
      await state.beforeAuthority?.();
      return state.authority;
    },
    snapshot: (id) => {
      const value = snapshots.get(id);
      return state.epoch ? { ...value, epoch: state.epoch } : value;
    },
    reply: (_viewer, event) => replies.push(JSON.parse(JSON.stringify(event))),
    owner: () => state.owner,
    ownerRevision: () => state.revision,
    authenticated: () => state.auth,
  });
  let requestId = 0;
  const send = async (event: MobileClientEvent, viewer = "viewer", device = "device") => {
    await service.handle({ ...event, viewerId: viewer, deviceId: device });
    return replies.at(-1)!;
  };
  const select = (recoveryId = "recovery", viewer = "viewer") =>
    send({ type: "session.select", sessionId: "history", recoveryId }, viewer);
  const view = async (before?: string, recoveryId = "recovery", viewer = "viewer") => {
    const reply = await send(
      {
        type: "session.historyView",
        sessionId: "history",
        recoveryId,
        requestId: String(++requestId),
        ...(before ? { before } : {}),
      },
      viewer,
    );
    if (reply.type !== "session.historyView") throw new Error("Unexpected history reply");
    return reply.result;
  };
  const detail = async (
    ref: string,
    cursor?: string,
    recoveryId = "recovery",
    viewer = "viewer",
  ) => {
    const reply = await send(
      {
        type: "session.historyDetail",
        sessionId: "history",
        recoveryId,
        requestId: String(++requestId),
        ref,
        ...(cursor ? { cursor } : {}),
      },
      viewer,
    );
    if (reply.type !== "session.historyDetail") throw new Error("Unexpected detail reply");
    return reply.result;
  };
  return {
    root,
    session,
    writer,
    snapshots,
    replies,
    state,
    service,
    send,
    select,
    view,
    detail,
    chat,
    outputCursor,
  };
}
const input = (id: string): StreamEvent => ({
  type: "session_user_message",
  text: id,
  clientMessageId: id,
});
const start = (id: string, args?: Record<string, unknown>): StreamEvent => ({
  type: "tool_use_start",
  toolCall: { id, toolName: "Read", ...(args ? { args } : {}) },
});
const result = (id: string, text: string): StreamEvent => ({
  type: "tool_result",
  result: { id, result: text },
});
const end: StreamEvent = { type: "turn_complete", reason: "completed" };
const simple = () => [
  input("stable-user"),
  { type: "stream_request_start", turnNumber: 1 } as StreamEvent,
  start("tool", { path: "fixture" }),
  result("tool", "owned result"),
  end,
];
function ok(value: Awaited<ReturnType<ReturnType<typeof fixture>["view"]>>): MobileHistoryView {
  expect(value.status).toBe("ok");
  if (value.status !== "ok") throw new Error("Expected verified view");
  return value;
}
function withoutRefs(item: MobileHistoryItem): unknown {
  const copy = { ...item } as Record<string, unknown>;
  for (const key of ["detailRef", "textDetailRef", "reasoningDetailRef", "activityGroupKey"])
    delete copy[key];
  return copy;
}

test("verified journal projection preserves external text/tool segments and complete paragraph bytes without source writes", async () => {
  const finalText = "First final paragraph.\n\n" + "Second paragraph ".repeat(400);
  const f = fixture(
    [
      input("ordered-input"),
      { type: "stream_request_start", turnNumber: 1, messageId: "external-request" },
      { type: "text_delta", text: "Before tool." },
      start("ordered-tool", { command: "owned" }),
      result("ordered-tool", "done"),
      { type: "text_delta", text: finalText },
      end,
    ],
    { producer: true },
  );
  const files = [
    "state.json",
    "transcript.jsonl",
    "output-journal.jsonl",
    "output-journal-head.json",
  ];
  const before = files.map((name) => readFileSync(join(f.root, "history", name)));
  await f.select();
  const view = ok(await f.view());
  expect(view.verifiedInputIds).toEqual(["ordered-input"]);
  expect(view.items.map((item) => item.kind)).toEqual(["user", "assistant", "tool", "assistant"]);
  const final = view.items.at(-1)!;
  expect(final.kind).toBe("assistant");
  if (final.kind !== "assistant" || !final.textDetailRef)
    throw new Error("Missing exact final-text detail");
  const detail = await f.detail(final.textDetailRef);
  expect(detail.status).toBe("ok");
  if (detail.status !== "ok") throw new Error("Missing detail body");
  expect(detail.complete).toBe(true);
  expect(JSON.parse(Buffer.from(detail.data, "base64").toString("utf8")).text).toBe(finalText);
  expect(view.through).toBe(f.outputCursor);
  files.forEach((name, index) =>
    expect(readFileSync(join(f.root, "history", name))).toEqual(before[index]),
  );
});

test("8.5 MiB/513 tools: small first page, complete earlier reconstruction and no eager detail body", async () => {
  const events: StreamEvent[] = [
    input("old-user"),
    { type: "stream_request_start", turnNumber: 1 },
  ];
  for (let i = 0; i < 513; i++) {
    events.push(start(`t${i}`, { index: i }), result(`t${i}`, "x".repeat(17_408)));
  }
  events.push(end);
  const f = fixture(events);
  await f.select();
  const started = performance.now();
  let page = ok(await f.view());
  const firstMs = performance.now() - started;
  const firstBytes = Buffer.byteLength(JSON.stringify(f.replies.at(-1)));
  expect(firstBytes).toBeLessThan(32 * 1024);
  expect(page.items.length).toBe(80);
  expect(page.verifiedInputIds).toContain("old-user");
  expect(page.items.some((item) => item.kind === "user")).toBe(false);
  const header = { ...page, items: [], before: undefined, start: 0, end: 0 };
  let items = page.items;
  let pages = 1;
  while (page.before) {
    const previousStart = page.start;
    page = ok(await f.view(page.before));
    expect(page.end).toBe(previousStart);
    expect({ ...page, items: [], before: undefined, start: 0, end: 0 }).toEqual(header);
    items = [...page.items, ...items];
    pages++;
  }
  expect(items.length).toBe(f.chat.items.length);
  expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
  const restored: unknown[] = [];
  for (const item of items) {
    const copy = withoutRefs(item) as Record<string, unknown>;
    if (item.kind === "tool") {
      expect(item.args).toBeUndefined();
      expect(item.result).toBeUndefined();
      expect(item.activityGroupKey).toBeTruthy();
      const detail = await f.detail(item.detailRef!);
      expect(detail.status).toBe("ok");
      if (detail.status !== "ok") throw new Error("Missing detail");
      expect(detail.complete).toBe(true);
      Object.assign(copy, JSON.parse(Buffer.from(detail.data, "base64").toString("utf8")));
    }
    restored.push(copy);
  }
  expect(restored).toEqual(f.chat.items);
  console.log(
    JSON.stringify({
      historyView: {
        sourceBodyBytes: 513 * 17_408,
        firstBytes,
        firstMs,
        pages,
        items: items.length,
        restoredHash: createHash("sha256").update(JSON.stringify(restored)).digest("hex"),
      },
    }),
  );
});

test("large UTF-8 details use bounded authenticated chunks and preserve missing args", async () => {
  const text = "汉字🙂".repeat(150_000);
  const f = fixture([
    input("user"),
    { type: "stream_request_start", turnNumber: 1 },
    { type: "text_delta", text },
    start("tool"),
    result("tool", text),
    end,
  ]);
  await f.select();
  const page = ok(await f.view());
  for (const item of page.items) {
    const ref =
      item.kind === "tool"
        ? item.detailRef
        : item.kind === "assistant"
          ? item.textDetailRef
          : undefined;
    if (!ref) continue;
    const buffers: Buffer[] = [];
    let cursor: string | undefined;
    do {
      const part = await f.detail(ref, cursor);
      expect(part.status).toBe("ok");
      if (part.status !== "ok") throw new Error("Missing part");
      expect(part.index).toBe(buffers.reduce((size, bytes) => size + bytes.length, 0));
      const bytes = Buffer.from(part.data, "base64");
      expect(bytes.length).toBeLessThanOrEqual(256 * 1024);
      expect(Buffer.byteLength(JSON.stringify(f.replies.at(-1)))).toBeLessThan(1024 * 1024);
      buffers.push(bytes);
      cursor = part.complete ? undefined : part.next;
      if (!cursor) expect(Buffer.concat(buffers).length).toBe(part.totalBytes);
    } while (cursor);
    expect(buffers.length).toBeGreaterThan(4);
    const value: MobileHistoryDetail = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers)),
    );
    expect(item.kind === "tool" ? value.result : value.text).toBe(text);
    if (item.kind === "tool") expect(Object.hasOwn(value, "args")).toBe(false);
  }
});

test("same SID reselection, forged/foreign cursor and viewer cannot reuse a retired view", async () => {
  const f = fixture(simple());
  await f.select();
  const old = ok(await f.view());
  const ref = old.items.find((item) => item.kind === "tool")!.detailRef!;
  await f.select("recovery-new");
  expect((await f.detail(ref)).status).toBe("incomplete");
  expect((await f.detail(ref, undefined, "recovery-new")).status).toBe("incomplete");
  const current = ok(await f.view(undefined, "recovery-new"));
  expect(current.viewId).not.toBe(old.viewId);
  await f.select("recovery", "other");
  expect(
    (
      await f.detail(
        current.items.find((item) => item.kind === "tool")!.detailRef!,
        undefined,
        "recovery",
        "other",
      )
    ).status,
  ).toBe("incomplete");
  expect((await f.view("forged.cursor", "recovery-new")).status).toBe("incomplete");
});

for (const mutation of [
  "ownerABA",
  "authority",
  "root",
  "auth",
  "epoch",
  "unpaired",
  "journal",
  "legacy",
] as const) {
  test(`cached details reject ${mutation} changes`, async () => {
    const f = fixture(simple());
    await f.select();
    const page = ok(await f.view());
    const ref = page.items.find((item) => item.kind === "tool")!.detailRef!;
    if (mutation === "ownerABA") f.state.revision += 2;
    if (mutation === "authority") f.state.authority = "new-authority";
    if (mutation === "root") f.state.root += "-unmounted";
    if (mutation === "auth") f.state.auth = false;
    if (mutation === "epoch") f.state.epoch = "new-snapshot-epoch";
    if (mutation === "unpaired")
      f.snapshots.append("history", { type: "error", error: "unpaired" });
    if (mutation === "journal" || mutation === "legacy") {
      const path = join(
        f.root,
        "history",
        mutation === "journal" ? "output-journal.jsonl" : "transcript.jsonl",
      );
      const bytes = readFileSync(path, "utf8");
      writeFileSync(
        path,
        bytes.replace(
          mutation === "journal" ? "owned result" : "fixture",
          mutation === "journal" ? "wrong result" : "changed",
        ),
      );
    }
    expect((await f.detail(ref)).status).toBe("incomplete");
  });
}

test("delegated input and queued follow-up are anchored before their live echoes", async () => {
  const f = fixture(simple());
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const engine = new Engine({
    cwd: f.root,
    sessionStorageDir: f.root,
    settingsScope: "isolated",
    headless: true,
    enabledBuiltinTools: [],
    maxTurns: 2,
    llm: {
      provider: "openai",
      model: "fixture",
      baseUrl: "http://fixture.invalid/v1",
      apiKey: "fixture",
    },
    clientDefaults: {
      retryMaxAttempts: 1,
      fetch: async (url) => {
        expect(String(url)).toBe("http://fixture.invalid/v1/chat/completions");
        entered.resolve();
        await release.promise;
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  });
  const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
  const [server, client] = createInProcessTransport();
  new AgentServer({ chatManager: manager, transport: server });
  const echoes: Array<{ id: string; anchored: boolean }> = [];
  const queued = Promise.withResolvers<unknown>();
  client.onMessage((frame) => {
    if ("method" in frame && frame.method === "agent/streamEvent") {
      const event = frame.params!.event as StreamEvent;
      f.snapshots.append("history", event);
      if (event.type === "session_user_message" && event.clientMessageId) {
        const anchored = readOutputJournal(f.root, "history").frames.some(
          ({ event: saved }) =>
            saved?.type === "session_user_message" &&
            saved.clientMessageId === event.clientMessageId,
        );
        echoes.push({ id: event.clientMessageId, anchored });
      }
      if (event.type === "turn_complete" && event.clientMessageId === "follow-up") done.resolve();
    } else if ("id" in frame && frame.id === "append" && "result" in frame) {
      queued.resolve(frame.result);
    } else if ("id" in frame && frame.id === "first" && "error" in frame) {
      entered.reject(new Error(frame.error?.message));
    }
  });
  try {
    client.send({
      jsonrpc: "2.0",
      method: "agent/run",
      id: "first",
      params: {
        sessionId: "history",
        task: "internal brief and first step",
        displayText: "first step",
        clientMessageId: "active",
        cwd: f.root,
      },
    });
    await entered.promise;
    await f.select();
    client.send({
      jsonrpc: "2.0",
      method: "agent/queueFollowUp",
      id: "append",
      params: {
        sessionId: "history",
        expectedClientMessageId: "active",
        clientMessageId: "follow-up",
        text: "another step",
      },
    });
    expect(await queued.promise).toMatchObject({ accepted: true });
    expect(ok(await f.view()).verifiedInputIds).toEqual(["stable-user", "active"]);
    release.resolve();
    await done.promise;
    expect(ok(await f.view()).verifiedInputIds).toEqual(["stable-user", "active", "follow-up"]);
    expect(echoes).toEqual([
      { id: "active", anchored: true },
      { id: "follow-up", anchored: true },
    ]);
  } finally {
    release.resolve();
    await manager.closeAllAsync();
    client.close();
    server.close();
  }
});

test("a published input without its journal anchor still blocks history", async () => {
  const f = fixture(simple());
  await f.select();
  f.snapshots.append("history", input("missing-input"));
  expect((await f.view()).status).toBe("incomplete");
});

test("unpaired coverage serves the read-only view with a declared gap, not a fallback", async () => {
  const f = fixture(simple());
  await f.select();
  f.snapshots.append("history", { type: "error", error: "unpaired" });
  const view = ok(await f.view());
  expect(view.snapshot).toMatchObject({ unpaired: false, historicalGap: true });
  expect(view.items.some((item) => item.kind === "tool")).toBe(true);
  // The uncursored event is not fabricated into the verified projection.
  expect(view.items.some((item) => item.kind === "system_error")).toBe(false);
});

test("a persisted unpaired flag (incomplete identity migration) keeps history and live suffix readable", async () => {
  const f = fixture(simple());
  // Sticky on-disk flag, as left by an identity migration that could not pair old output.
  new SessionOutputCoverageStore(() => f.root).record("history", {
    unpaired: true,
    inputIds: [],
  });
  const files = ["state.json", "output-journal.jsonl", "transcript.jsonl"];
  const before = files.map((name) => readFileSync(join(f.root, "history", name)));
  expect(f.snapshots.get("history").outputUnpaired).toBe(true);
  await f.select();
  const view = ok(await f.view());
  expect(view.snapshot).toMatchObject({ unpaired: false, historicalGap: true });
  expect(view.through).toBe(f.outputCursor);
  expect(view.items.some((item) => item.kind === "user" && item.text === "stable-user")).toBe(true);
  const ref = view.items.find((item) => item.kind === "tool")!.detailRef!;
  expect((await f.detail(ref)).status).toBe("ok");
  // Reading never repairs or rewrites the strict on-disk proof or its sources.
  files.forEach((name, index) =>
    expect(readFileSync(join(f.root, "history", name))).toEqual(before[index]),
  );
  // Live output after the view still joins through the frozen suffix read.
  const answer: StreamEvent = {
    type: "assistant_message",
    message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
  } as StreamEvent;
  const cursor = f.writer.append(answer);
  f.snapshots.append("history", { ...answer, outputCursor: cursor });
  const suffix = await f.send({
    type: "session.outputJournal",
    sessionId: "history",
    recoveryId: "recovery",
    requestId: "suffix",
    after: view.through,
    frozenSnapshot: true,
  });
  expect(suffix).toMatchObject({
    type: "session.outputJournal",
    page: { status: "ok", complete: true, through: cursor },
    snapshot: { unpaired: false, historicalGap: true, outputCursor: cursor },
  });
  expect(readFileSync(join(f.root, "history", "state.json"))).toEqual(before[0]);
  expect(f.snapshots.get("history").outputUnpaired).toBe(true);
});

test("active assistant, unfinished tool outside tail and orphan body require full verified fallback", () => {
  const filler = Array.from({ length: 81 }, (_, index) => ({
    kind: "system" as const,
    id: `s${index}`,
    text: "later",
  }));
  expect(() =>
    projectHistoryView(
      {
        ...initialChatState(),
        items: [
          { kind: "assistant", id: "active", text: "", reasoning: "", done: false },
          ...filler,
        ],
        liveByAgent: { main: "active" },
      },
      new Map(),
    ),
  ).toThrow(UnsupportedHistoryView);
  expect(() =>
    projectHistoryView(
      {
        ...initialChatState(),
        items: [{ kind: "tool", id: "active", name: "Read", done: false }, ...filler],
      },
      new Map(),
    ),
  ).toThrow(UnsupportedHistoryView);
  expect(() =>
    projectHistoryView(
      { ...initialChatState(), orphanResults: { missing: { result: "body" } } },
      new Map(),
    ),
  ).toThrow(UnsupportedHistoryView);
});

test("delayed authority cannot publish after selection revocation and permits bounded busy retry", async () => {
  const f = fixture(simple());
  await f.select();
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delayed = false;
  f.state.beforeAuthority = async () => {
    if (!delayed) {
      delayed = true;
      entered();
      await gate;
    }
  };
  const first = f.view();
  await enteredPromise;
  await f.select("next");
  expect((await f.view(undefined, "next")).status).toBe("busy");
  release();
  expect((await first).status).toBe("incomplete");
  expect((await f.view(undefined, "next")).status).toBe("ok");
});

for (const events of [[], simple()]) {
  test(`native journal without a legacy cutover supports ${events.length ? "events" : "an empty new session"}`, async () => {
    const f = fixture(events, { noBase: true });
    await f.select();
    const page = ok(await f.view());
    expect(
      page.items
        .map(withoutRefs)
        .map((item: any) => ({ ...item, args: undefined, result: undefined })),
    ).toEqual(f.chat.items.map((item) => ({ ...item, args: undefined, result: undefined })));
  });
}
test("external producer-only journal retains explicit turn grouping", async () => {
  const f = fixture(simple(), { producer: true });
  await f.select();
  const page = ok(await f.view());
  expect(page.items.find((item) => item.kind === "tool")!.activityGroupKey).toBeTruthy();
});

test("final authorization await cannot conceal a source rewrite", async () => {
  const f = fixture(simple());
  await f.select();
  let checks = 0;
  f.state.beforeAuthority = async () => {
    if (++checks === 3) {
      const path = join(f.root, "history", "output-journal.jsonl");
      writeFileSync(path, readFileSync(path, "utf8").replace("owned result", "wrong result"));
    }
  };
  expect((await f.view()).status).toBe("incomplete");
  expect(checks).toBeGreaterThanOrEqual(3);
});

test("an owner ABA during awaited authorization cannot publish a candidate", async () => {
  const f = fixture(simple());
  await f.select();
  f.state.beforeAuthority = async () => {
    f.state.owner = 2;
    f.state.revision++;
    await Promise.resolve();
    f.state.owner = 1;
    f.state.revision++;
  };
  expect((await f.view()).status).toBe("incomplete");
});

test("frozen earlier pages retain original control proof after legitimate appended live output", async () => {
  const events: StreamEvent[] = [];
  for (let i = 0; i < 90; i++) events.push(input(`input-${i}`));
  events.push(end);
  const f = fixture(events);
  await f.select();
  const first = ok(await f.view());
  const cursor = f.writer.append(input("new-live-input"));
  f.snapshots.append("history", { ...input("new-live-input"), outputCursor: cursor });
  const older = ok(await f.view(first.before));
  expect(older.snapshot).toEqual(first.snapshot);
  expect(older.verifiedInputIds).toEqual(first.verifiedInputIds);
  expect(older.state).toEqual(first.state);
  expect(older.through).toBe(first.through);
  const fresh = ok(await f.view());
  expect(fresh.verifiedInputIds).toContain("new-live-input");
  expect(fresh.through).toBe(cursor);
});

test("eight shared read slots are bounded; revoked requests never become successful busy fallback", async () => {
  const f = fixture(simple());
  const refs: string[] = [];
  for (let i = 0; i < 8; i++) {
    await f.select("recovery", `v${i}`);
    refs.push(
      ok(await f.view(undefined, "recovery", `v${i}`)).items.find((item) => item.kind === "tool")!
        .detailRef!,
    );
  }
  await f.select("recovery", "ninth");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.state.beforeAuthority = async () => {
    await gate;
  };
  const pending = refs.map((ref, i) => f.detail(ref, undefined, "recovery", `v${i}`));
  await Promise.resolve();
  expect((await f.view(undefined, "recovery", "ninth")).status).toBe("busy");
  f.service.revoke("ninth");
  expect((await f.view(undefined, "recovery", "ninth")).status).toBe("incomplete");
  release();
  expect((await Promise.all(pending)).every((result) => result.status === "ok")).toBe(true);
});

test("LRU eviction retires old opaque references and a new view restores details", async () => {
  const f = fixture(simple());
  let firstRef = "";
  for (let i = 0; i < 9; i++) {
    await f.select("recovery", `v${i}`);
    const page = ok(await f.view(undefined, "recovery", `v${i}`));
    if (!i) firstRef = page.items.find((item) => item.kind === "tool")!.detailRef!;
  }
  expect((await f.detail(firstRef, undefined, "recovery", "v0")).status).toBe("incomplete");
  const current = ok(await f.view(undefined, "recovery", "v0"));
  const currentRef = current.items.find((item) => item.kind === "tool")!.detailRef!;
  expect(currentRef).not.toBe(firstRef);
  expect((await f.detail(currentRef, undefined, "recovery", "v0")).status).toBe("ok");
});

function countBuilds() {
  const store = MobileHistoryViewStore.prototype as unknown as {
    build: (...args: unknown[]) => Promise<unknown>;
  };
  const original = store.build;
  const counter = { builds: 0 };
  store.build = function (this: unknown, ...args: unknown[]) {
    counter.builds++;
    return original.apply(this, args);
  };
  cleanups.push(() => {
    store.build = original;
  });
  return counter;
}

test("reopening an unchanged Session reuses its projection with fresh opaque references", async () => {
  const counter = countBuilds();
  const f = fixture(simple());
  await f.select();
  const first = ok(await f.view());
  const firstRef = first.items.find((item) => item.kind === "tool")!.detailRef!;
  await f.select("recovery-again");
  const again = ok(await f.view(undefined, "recovery-again"));
  expect(counter.builds).toBe(1);
  expect(again.items.map(withoutRefs)).toEqual(first.items.map(withoutRefs));
  expect({ ...again, items: [], viewId: "" }).toEqual({ ...first, items: [], viewId: "" });
  expect(again.viewId).not.toBe(first.viewId);
  const ref = again.items.find((item) => item.kind === "tool")!.detailRef!;
  expect(ref).not.toBe(firstRef);
  expect(await f.detail(ref, undefined, "recovery-again")).toMatchObject({
    status: "ok",
    complete: true,
  });
  // A failed detail retires the view, so the retired reference is checked last.
  expect((await f.detail(firstRef, undefined, "recovery-again")).status).toBe("incomplete");
});

for (const change of ["appended", "epoch", "owner", "checkpoint", "rewrite"] as const) {
  test(`a reused projection is rebuilt after a ${change} change`, async () => {
    const counter = countBuilds();
    const f = fixture(simple());
    await f.select();
    ok(await f.view());
    let cursor = f.outputCursor;
    if (change === "appended") {
      cursor = f.writer.append(input("new-live-input"));
      f.snapshots.append("history", { ...input("new-live-input"), outputCursor: cursor });
    }
    if (change === "epoch") f.state.epoch = "new-snapshot-epoch";
    if (change === "owner") f.state.revision++;
    if (change === "checkpoint") f.service.revokeSession("history");
    if (change === "rewrite") {
      const path = join(f.root, "history", "output-journal.jsonl");
      writeFileSync(path, readFileSync(path, "utf8").replace("owned result", "wrong result"));
    }
    await f.select("recovery-again");
    const reply = await f.view(undefined, "recovery-again");
    if (change === "rewrite") {
      // The raw prefix check still runs for a reused projection.
      expect(reply.status).toBe("incomplete");
      expect(counter.builds).toBe(1);
      await f.select("recovery-third");
      expect((await f.view(undefined, "recovery-third")).status).not.toBe("ok");
      expect(counter.builds).toBe(2);
      return;
    }
    const view = ok(reply);
    expect(counter.builds).toBe(2);
    expect(view.through).toBe(cursor);
    if (change === "appended") expect(view.verifiedInputIds).toContain("new-live-input");
  });
}

test("ambiguous item IDs and serialized views over the 32 MiB budget are unsupported", () => {
  const item = { kind: "system" as const, id: "same", text: "owned" };
  expect(() =>
    projectHistoryView({ ...initialChatState(), items: [item, item] }, new Map()),
  ).toThrow(UnsupportedHistoryView);
  expect(() =>
    projectHistoryView(
      {
        ...initialChatState(),
        items: [
          {
            kind: "tool",
            id: "big",
            name: "Read",
            done: true,
            result: "x".repeat(32 * 1024 * 1024),
          },
        ],
      },
      new Map(),
    ),
  ).toThrow(UnsupportedHistoryView);
});

test("missing visible input receipt is only served as a declared gap", async () => {
  const f = fixture(simple());
  await f.select();
  f.snapshots.append("history", { ...input("not-in-journal"), outputCursor: f.outputCursor });
  const view = ok(await f.view());
  expect(view.snapshot).toMatchObject({ unpaired: false, historicalGap: true });
  expect(view.verifiedInputIds).not.toContain("not-in-journal");
});

test("actual Main dispatcher awaits read-only lazy history routes without launching work", async () => {
  const { handleClientEvent } = await import("./handle-client-event.js");
  const f = fixture(simple());
  await f.select();
  const ctx = { outputRecovery: f.service } as import("./handle-client-event.js").OrchestratorCtx;
  await handleClientEvent(ctx, {
    type: "session.historyView",
    sessionId: "history",
    recoveryId: "recovery",
    requestId: "view",
    viewerId: "viewer",
    deviceId: "device",
  });
  const reply = f.replies.at(-1)!;
  expect(reply.type).toBe("session.historyView");
  if (reply.type !== "session.historyView") throw new Error("Missing view");
  const view = ok(reply.result);
  const ref = view.items.find((item) => item.kind === "tool")!.detailRef!;
  await handleClientEvent(ctx, {
    type: "session.historyDetail",
    sessionId: "history",
    recoveryId: "recovery",
    requestId: "detail",
    ref,
    viewerId: "viewer",
    deviceId: "device",
  });
  expect(f.replies.at(-1)).toMatchObject({
    type: "session.historyDetail",
    result: { status: "ok", complete: true },
  });
});

test("aggregate 64 MiB budget evicts a view before the eight-view count limit", async () => {
  const body = "x".repeat(8 * 1024 * 1024);
  const f = fixture([
    input("user"),
    { type: "stream_request_start", turnNumber: 1 },
    start("one"),
    result("one", body),
    start("two"),
    result("two", body),
    end,
  ]);
  let firstRef = "";
  for (let i = 0; i < 4; i++) {
    await f.select("recovery", `v${i}`);
    const page = ok(await f.view(undefined, "recovery", `v${i}`));
    if (!i) firstRef = page.items.find((item) => item.kind === "tool")!.detailRef!;
  }
  expect((await f.detail(firstRef, undefined, "recovery", "v0")).status).toBe("incomplete");
});

test("legacy raw prefix remains verified for every large-detail part", async () => {
  const legacyText = "z".repeat(8 * 1024 * 1024);
  const detailText = "汉🙂".repeat(160_000);
  const f = fixture([start("tool"), result("tool", detailText), end], { legacyText });
  await f.select();
  const page = ok(await f.view());
  const ref = page.items.find((item) => item.kind === "tool")!.detailRef!;
  const started = performance.now();
  const chunks: Buffer[] = [];
  let cursor: string | undefined;
  do {
    const part = await f.detail(ref, cursor);
    expect(part.status).toBe("ok");
    if (part.status !== "ok") throw new Error("Missing legacy detail");
    chunks.push(Buffer.from(part.data, "base64"));
    cursor = part.complete ? undefined : part.next;
  } while (cursor);
  expect(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))).result,
  ).toBe(detailText);
  const elapsedMs = performance.now() - started;
  console.log(
    JSON.stringify({
      legacyDetail: {
        prefixBytes: Buffer.byteLength(legacyText),
        detailBytes: Buffer.concat(chunks).length,
        pages: chunks.length,
        elapsedMs,
      },
    }),
  );
  const file = join(f.root, "history", "transcript.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace("zzzz", "yyyy"));
  expect((await f.detail(ref)).status).toBe("incomplete");
});

test("active tool and assistant bodies stay inline for subsequent live deltas", () => {
  const text = "x".repeat(10_000);
  const assistant = {
    kind: "assistant" as const,
    id: "active",
    text,
    reasoning: text,
    done: false,
  };
  const tool = {
    kind: "tool" as const,
    id: "tool",
    name: "Read",
    args: { text },
    result: text,
    done: false,
  };
  const view = projectHistoryView(
    { ...initialChatState(), items: [assistant, tool], liveByAgent: { main: "active" } },
    new Map([["tool", "same-turn"]]),
  );
  expect(view.items).toEqual([assistant, tool]);
  expect(view.details.size).toBe(0);
});

test("final outer authorization fence rejects a changed scope before dispatching verified data", async () => {
  const f = fixture(simple());
  await f.select();
  let checks = 0;
  f.state.beforeAuthority = async () => {
    // Initial read, projection, source verification, then the outer reply fence.
    if (++checks === 4) f.state.authority = "unmounted-root";
  };
  expect((await f.view()).status).toBe("incomplete");
  expect(checks).toBeGreaterThanOrEqual(4);
});

test("continuous journal writes across every authorization await do not starve the frozen first view", async () => {
  const events = simple();
  // Force multiple real journal pages while a live producer keeps advancing.
  for (let i = 0; i < 12; i++)
    events.push(start(`history-${i}`), result(`history-${i}`, "x".repeat(100_000)));
  const f = fixture(events);
  await f.select();
  let writes = 0;
  f.state.beforeAuthority = async () => {
    const event: StreamEvent =
      writes++ === 0
        ? { type: "stream_request_start", turnNumber: 2 }
        : { type: "text_delta", text: "live " };
    const outputCursor = f.writer.append(event);
    f.snapshots.append("history", { ...event, outputCursor });
    await Promise.resolve();
  };
  const page = ok(await f.view());
  expect(writes).toBeGreaterThan(4);
  expect(page.snapshot.outputCursor).toBe(page.through);
  expect(f.snapshots.get("history").outputCursor).not.toBe(page.through);
  const active = page.items.find((item) => item.kind === "assistant" && !item.done);
  expect(active).toBeDefined();
  expect(active).not.toHaveProperty("textDetailRef");
  expect(page.verifiedInputIds).toContain("stable-user");
});

test("frozen suffix snapshots require a successful current history view and retain the captured prefix", async () => {
  const f = fixture(simple());
  await f.select();
  const request = (frozenSnapshot = true) =>
    f.send({
      type: "session.outputJournal",
      sessionId: "history",
      recoveryId: "recovery",
      requestId: "suffix",
      after: f.outputCursor,
      ...(frozenSnapshot ? { frozenSnapshot: true as const } : {}),
    });
  expect(await request()).toMatchObject({ page: { status: "incomplete" } });
  await f.view();
  const included = f.writer.append(input("captured"));
  f.snapshots.append("history", { ...input("captured"), outputCursor: included });
  let checks = 0;
  f.state.beforeAuthority = async () => {
    if (++checks === 2) {
      const outputCursor = f.writer.append(input("later"));
      f.snapshots.append("history", { ...input("later"), outputCursor });
    }
  };
  const reply = await request();
  expect(reply).toMatchObject({
    page: { status: "ok", through: included },
    snapshot: { outputCursor: included },
  });
  expect(f.snapshots.get("history").outputCursor).not.toBe(included);
  expect(reply.type).toBe("session.outputJournal");
  if (reply.type !== "session.outputJournal") throw new Error("Missing suffix");
  expect(reply.snapshot?.inputIds ?? []).not.toContain("later");
  expect(await request(false)).toMatchObject({
    snapshot: { outputCursor: f.snapshots.get("history").outputCursor },
  });
  await f.select("new-selection");
  expect(
    await f.send({
      type: "session.outputJournal",
      sessionId: "history",
      recoveryId: "new-selection",
      requestId: "suffix",
      after: included,
      frozenSnapshot: true,
    }),
  ).toMatchObject({ page: { status: "incomplete" } });
});

for (const change of ["unpaired", "ownerABA", "epoch", "legacy"] as const) {
  test(`frozen suffix still rejects ${change} after its raw read`, async () => {
    const f = fixture(simple());
    await f.select();
    await f.view();
    let checks = 0;
    f.state.beforeAuthority = async () => {
      if (++checks !== 2) return;
      if (change === "unpaired")
        f.snapshots.append("history", { type: "error", error: "unpaired" });
      if (change === "ownerABA") f.state.revision += 2;
      if (change === "epoch") f.state.epoch = "new-epoch";
      if (change === "legacy") {
        const path = join(f.root, "history", "transcript.jsonl");
        writeFileSync(path, readFileSync(path, "utf8").replace("fixture", "changed"));
      }
    };
    expect(
      await f.send({
        type: "session.outputJournal",
        sessionId: "history",
        recoveryId: "recovery",
        requestId: "suffix",
        after: f.outputCursor,
        frozenSnapshot: true,
      }),
    ).toMatchObject({ page: { status: "incomplete" } });
  });
}

test("frozen suffix continuation allows its real per-page snapshot to advance beyond an old through", async () => {
  const f = fixture(simple());
  await f.select();
  await f.view();
  const event = result("large-suffix", "x".repeat(1_500_000));
  const through = f.writer.append(event);
  f.snapshots.append("history", { ...event, outputCursor: through });
  const first = await f.send({
    type: "session.outputJournal",
    sessionId: "history",
    recoveryId: "recovery",
    requestId: "first",
    after: f.outputCursor,
    frozenSnapshot: true,
  });
  expect(first).toMatchObject({
    page: { status: "ok", complete: false, through },
    snapshot: { outputCursor: through },
  });
  if (first.type !== "session.outputJournal") throw new Error("Missing suffix");
  const later = f.writer.append(input("later"));
  f.snapshots.append("history", { ...input("later"), outputCursor: later });
  const next = await f.send({
    type: "session.outputJournal",
    sessionId: "history",
    recoveryId: "recovery",
    requestId: "next",
    after: first.page.next,
    through,
    frozenSnapshot: true,
  });
  expect(next).toMatchObject({
    page: { status: "ok", complete: true, through },
    snapshot: { outputCursor: later },
  });
});

test("mobile history views exclude local checkpoint and hook context", async () => {
  const f = fixture(simple(), { privateContext: true });
  await f.select();
  const view = ok(await f.view());
  const wire = JSON.stringify(view);
  expect(wire).not.toContain(CONTEXT_CANARY);
  expect(wire).toContain(PUBLIC_PROMPT);
  expect(wire).toContain(PUBLIC_ANSWER);
  expect(JSON.stringify(f.session.transcript.toMessages())).toContain(`${CONTEXT_CANARY}:rewrite`);
});

test("a short GatewayReply keeps its text inline so the phone can show what a channel received", () => {
  const tool = (id: string, name: string, text: string) => ({
    kind: "tool" as const,
    id,
    name,
    args: { text },
    result: "ok",
    done: true,
  });
  const view = projectHistoryView(
    {
      ...initialChatState(),
      items: [
        tool("reply", "GatewayReply", "发到微信的话"),
        tool("long", "GatewayReply", "长".repeat(4000)),
        tool("read", "Read", "/tmp/a"),
      ],
    },
    new Map(),
  );
  expect(view.items[0]).toMatchObject({
    args: { text: "发到微信的话" },
    detailRef: expect.any(String),
  });
  expect(view.items[1]).not.toHaveProperty("args");
  expect(view.items[2]).not.toHaveProperty("args");
});
