// A Hub stopped mid-reply after accepting input: the real output writer has
// flushed a text_delta but no terminal frame. On restart the Host answers
// running=false. Reopening or reconnecting must allow exactly one follow-up.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { SessionManager } from "@cjhyy/code-shell-core";
import { buildWrappedOnStream, createRunOutputJournalPolicy } from "../../core/src/engine/run-stream.js";
import { createHubSessionInput } from "../../server/src/serve/hub-session-input.js";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { useHubController } from "./useHubController.js";

type Request = { id: string; method: string; params: Record<string, unknown> };
type Reply = { result?: unknown; error?: unknown; run?: { finish(): unknown } } | undefined;

const hubProject = "fixture-hub-project";
const sessionId = "restart-chat";
const submit = "session-v2/sessions/submitInput";
const originalFetch = globalThis.fetch;
const OriginalSocket = globalThis.WebSocket;
const cleanups: Array<() => Promise<void> | void> = [];

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static respond?: (request: Request) => unknown;
  readyState = 0;
  onclose?: (event: { code: number }) => void;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  send(raw: string) {
    const response = Socket.respond?.(JSON.parse(raw) as Request);
    if (response !== undefined) queueMicrotask(() => this.deliver(response));
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = OriginalSocket;
  setApiProject(null);
  setApiWorkspace(undefined);
});

function environment() {
  ensureMiniDom();
  Socket.instances = [];
  Socket.respond = undefined;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  setApiProject("12345678-1234-1234-1234-1234567890ab");
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as typeof fetch;
  let location = new URL("http://localhost/");
  for (const [target, name, descriptor] of [
    [window, "location", { get: () => location }],
    [globalThis, "location", { get: () => location }],
    [window, "history", { value: { state: null, replaceState(_s: unknown, _u: string, url: string | URL) {
      location = new URL(String(url), location);
    } } }],
  ] as const) {
    const previous = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, ...descriptor });
    cleanups.push(() => {
      if (previous) Object.defineProperty(target, name, previous);
      else delete (target as Record<string, unknown>)[name];
    });
  }
}

/** Real Hub input handler, SQLite directory, SessionManager and output writer. */
async function interruptedHub(terminal: boolean, cold: boolean) {
  environment();
  const root = mkdtempSync(join(tmpdir(), "hub-restart-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  const data = join(root, "data");
  const storage = join(root, "sessions");
  mkdirSync(cwd);
  let sessions = new SessionManager(storage);
  let hub = createHubSessionInput(data, cwd, hubProject, sessions);
  cleanups.push(() => hub.close());
  const ask = (method: string, params: unknown) => hub.handle(method, params, "fixture") as Reply;
  const hello = ask("initialize", { sessionVersions: [2], ordinaryInput: true, inputReceipts: true })!
    .result as { hostId: string };
  const key = { hostId: hello.hostId, sessionId, projectId: hubProject, operationId: "op-A", inputId: "in-A" };
  const receipt = () => (ask("session-v2/sessions/getInputReceipt", key)!.result as { status: string }).status;
  const start = ask(submit, { ...key, channel: "native", input: { task: "A" } })!.run as unknown as {
    finish(): unknown;
    workerParams: { workspaceContext: { sessionMainRootId: string }; sessionInputToken: string };
  };
  start.finish();
  const { workspaceContext, sessionInputToken } = start.workerParams;
  const bundle = sessions.create(cwd, "fixture", "openai", sessionId);
  sessions.saveStateOrUpdateFields(bundle.state, {
    project: { projectId: hubProject, mainRootId: workspaceContext.sessionMainRootId },
    sessionV2CreatedAt: bundle.state.startedAt,
  });
  const anchor = bundle.transcript.append("message", {
    role: "user", content: "A", clientMessageId: "in-A", sessionInputToken,
  });
  sessions.startSessionRun(bundle.state, anchor.id, "in-A");
  expect(receipt()).toBe("accepted");

  const seen: string[] = [];
  const stream = buildWrappedOnStream({
    getSession: () => bundle,
    setLatestTodos: () => {},
    userOnStream: (event) => void seen.push(event.type),
    outputJournal: { ...createRunOutputJournalPolicy(sessions, () => bundle, () => anchor.id), deltaFlushMs: 15 },
  });
  stream({ type: "session_started", sessionId, promptTokens: 1 });
  stream({ type: "stream_request_start", turnNumber: 1 });
  stream({ type: "text_delta", text: "part one" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(seen).toContain("output_checkpoint");
  if (terminal) {
    stream({ type: "turn_complete", reason: "completed" });
    stream.finish();
  }
  // The process stops: a new SessionManager and input handler, no live run.
  const restart = () => {
    hub.close();
    sessions = new SessionManager(storage);
    hub = createHubSessionInput(data, cwd, hubProject, sessions);
    expect(receipt()).toBe("accepted");
  };
  if (cold) restart();

  let live = !cold;
  let revision = live ? 1 : 0;
  const writes: string[] = [];
  const idleAnswers: number[] = [];
  Socket.respond = ({ id, method, params }) => {
    if (method === "serve/sessionRunStatus") {
      const ids = params.sessionIds as string[];
      if (ids.includes(sessionId) && !live) idleAnswers.push(revision);
      return { id, result: { revision, sessions: ids.map((item) => ({ sessionId: item, running: item === sessionId && live })) } };
    }
    if (method === "serve/approval.snapshot") return { id, result: { approvals: [], leases: [] } };
    if (method === "agent/query") return { id, result: { type: "sessions", data: [] } };
    if (method === submit || method === "agent/run") writes.push(method);
    const reply = ask(method, params);
    if (reply?.run) return { id, result: reply.run.finish() };
    return { id, ...reply };
  };
  const hook = await renderHook(() => useHubController({ hub: true }));
  cleanups.push(() => hook.unmount());
  const app = () => hook.result.current;
  const step = (fn: () => unknown) => act(async () => {
    await fn();
    for (let i = 0; i < 12; i++) await flushMicrotasks();
  });
  const socket = () => Socket.instances.at(-1)!;
  const open = () => step(() => {
    socket().readyState = 1;
    socket().onopen?.();
  });
  const select = () => step(() => app().selectSession(sessionId));
  await open();
  await select();
  return {
    app, select, writes, idleAnswers,
    reconnect: async () => {
      live = false;
      revision = 0;
      restart();
      await step(() => {
        socket().close();
        app().retryConnection();
      });
      await open();
    },
    attempt: async () => {
      await step(() => app().setDraft("follow up"));
      let sent = false;
      await step(() => {
        sent = app().send();
      });
      return sent;
    },
    text: () => app().chat.items.flatMap((item) => (item.kind === "assistant" ? [item.text] : [])).join(""),
  };
}

for (const cold of [true, false])
  for (const terminal of [true, false])
    test(`real output writer after restart: ${terminal ? "completed" : "interrupted"} reply, ${cold ? "new page" : "reconnect"}`, async () => {
      const f = await interruptedHub(terminal, cold);
      if (!cold) {
        expect(f.app().running).toBe(true);
        await f.reconnect();
      }
      await f.select();
      expect(f.idleAnswers).toEqual([0, 0]);
      expect(f.app().loading).toBe(false);
      expect(f.app().uncertain).toBe(false);
      expect(f.app().approvals).toHaveLength(0);
      // Durable fragments stay; only the replayed run state yields to the Host.
      expect(f.text()).toBe("part one");
      expect(f.app().chat.run).toBe(terminal ? "completed" : "idle");
      expect(f.writes).toEqual([]);
      expect(await f.attempt()).toBe(true);
      // The follow-up is sent once; nothing replays the original input.
      expect(f.writes).toEqual([submit]);
      expect(await f.attempt()).toBe(false);
      expect(f.writes).toEqual([submit]);
    });
