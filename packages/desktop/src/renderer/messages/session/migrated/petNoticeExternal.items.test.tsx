// The renderer-fold parts of src/main/pet/pet-notice-external-stream.test.ts
// on the v3 read path. That suite used the old renderer fold
// (`applyStreamEvent`) only to check what the desktop chat shows for the
// stream an external runtime (Codex / Claude Code in Main) publishes. Here the
// real ExternalRuntimeService, with the same fake provider, produces the
// events and journal; the real core fold, SessionClient and SessionMessages
// show them. The Main-side notice assertions stay in the original file.
// Mapping: docs/todo/session-v2-step6-test-migration/pet-notice-external-stream.test.md
import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Main-side service under test, as in the original suite (test-only).
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { sessionsRoot, type StreamEvent, type ToolRegistry } from "@cjhyy/code-shell-core";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import { fixture, type Frame } from "../../../../../scripts/session-items-fixture";
import {
  ExternalRuntimeService,
  type ExternalRuntimeServiceDeps,
} from "../../../../main/external-runtime-service.js";
import { SessionMessages } from "../SessionMessages";

type StartArgs = Parameters<NonNullable<ExternalRuntimeServiceDeps["startSession"]>>[0];
type ProviderTurn = (args: StartArgs, emit: (event: StreamEvent) => void) => Promise<void>;
let providerTurn: ProviderTurn | undefined;
/** The provider runtime, injected exactly as in the Main suite: no CLI, no network. */
const startSession = (async (args: StartArgs) => ({
  kind: args.kind,
  businessSessionId: args.businessSessionId,
  runtimeSessionId: "fixture-provider-session",
  listTools: () => [],
  close: async () => {},
  interrupt: async () => {},
  send: async (_input: unknown, onEvent: (event: StreamEvent) => void) => {
    let terminal = false;
    await providerTurn?.(args, (event) => {
      terminal ||= event.type === "turn_complete";
      onEvent(event);
    });
    if (!terminal) onEvent({ type: "turn_complete", reason: "completed" });
    return { done: Promise.resolve(), accepted: true as const };
  },
})) as unknown as NonNullable<ExternalRuntimeServiceDeps["startSession"]>;

const CODEX = "s-codex-notice";
let home: string;
let previousHome: string | undefined;
let svc: ExternalRuntimeService;
const published: StreamEvent[] = [];
const cleanup: (() => void)[] = [];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "codeshell-external-items-"));
  previousHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(home, "home");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  published.length = 0;
  providerTurn = undefined;
  svc = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    registerSession: () => {},
    releaseSession: () => {},
    emit: (_sessionId, event) => {
      published.push(event);
    },
    readMainAuthority: () => ({ projectTrusted: false }),
    prepareRuntimeLaunch: async () => ({ command: "/fixture/codex", env: { PATH: "/fixture" } }),
    startSession,
    backgroundWork: {
      subscribe: () => () => undefined,
      claimResults: () => undefined,
      hasPending: () => false,
      hasRunning: () => false,
      dropSession: () => undefined,
    },
  });
  await svc.start({ kind: "codex", sessionId: CODEX, cwd });
});

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  await svc.stopAll();
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const tool = (toolName: string, id = `call-${toolName}`): StreamEvent[] => [
  { type: "tool_use_start", toolCall: { id, toolName, args: {} } },
  { type: "tool_result", result: { id, toolName, result: "ok" } },
];
const reply = (text: string): StreamEvent => ({ type: "text_delta", text });
/** The journal the Host folds, each frame under the run it was written in. */
const journal = () =>
  readOutputJournal(sessionsRoot(), CODEX).frames.map((frame) => ({
    ...frame.event,
    runId: frame.runId,
  })) as unknown as Frame[];

function props(el: any) {
  return el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!] ?? {};
}
function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}
/** Frames → real fold → SessionClient → SessionMessages, opened cold. */
async function show(frames: Frame[]) {
  ensureMiniDom();
  const f = await fixture(frames);
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(<SessionMessages client={f.client} />);
    await f.client.open("s");
  });
  const items = () => f.client.current!.state.items.filter((i) => !i.parentItemId) as any[];
  return {
    text: () => content(el),
    items,
    rows: (type: string) =>
      all(el).filter((x) => props(x)["data-item-type"] === type && !props(x)["data-parent"]),
  };
}

// old: "a run carries a message id only when its message was announced" (renderer part)
test("a host message's run is shown under Mimi's announced message, live as published", async () => {
  providerTurn = async (_args, emit) => {
    for (const event of [...tool("Bash"), reply("好了")]) emit(event);
  };
  await svc.send(CODEX, { text: "跑测试", clientMessageId: "cm-renderer" });
  published.length = 0;
  await svc.send(CODEX, {
    text: "Mimi 转来的",
    displayText: "Mimi 转来的",
    clientMessageId: "cm-mimi",
    trigger: "host_message",
  });
  // Published live, the message carried the id the run then closed with.
  expect(published.find((e) => e.type === "turn_complete")).toMatchObject({
    clientMessageId: "cm-mimi",
  });
  // What every window folds: the journal, from Mimi's message on.
  const frames = journal();
  const v = await show(frames.slice(frames.findIndex((e: any) => e.clientMessageId === "cm-mimi")));
  const [first, second] = v.items();
  expect(first).toMatchObject({
    type: "userMessage",
    clientMessageId: "cm-mimi",
    text: { text: "Mimi 转来的" },
  });
  expect(second).toMatchObject({ status: "completed" });
  expect(second.type).not.toBe("userMessage");
  expect(second.type).not.toBe("agentMessage");
  // One turn: the run is folded under the message, not dropped or split.
  expect(new Set(v.items().map((i) => i.turnId)).size).toBe(1);
  expect(v.text().split("Mimi 转来的")).toHaveLength(2);
  expect(v.text()).toContain("好了");
});

// old: "Goal rounds keep the prompt: hidden continuations keep their own (no) message id" (renderer part)
test("a reload of a Goal's rounds shows the owner's prompt once and every round's tool", async () => {
  providerTurn = async (_args, emit) => {
    for (const event of [...tool("Bash", `call-${Math.random()}`), reply("round")]) emit(event);
  };
  await svc.send(CODEX, {
    text: "做迁移",
    displayText: "做迁移",
    clientMessageId: "cm-1",
    goal: { objective: "迁移", maxTurns: 3 },
  });
  const v = await show(journal());
  const users = v.items().filter((i) => i.type === "userMessage");
  expect(users.map((u) => [u.text.text, u.clientMessageId])).toEqual([["做迁移", "cm-1"]]);
  expect(v.rows("userMessage")).toHaveLength(1);
  const tools = v
    .items()
    .filter((i) => !["userMessage", "agentMessage", "goal", "reasoning"].includes(i.type));
  expect(tools).toHaveLength(3);
});

// old: "an open question is asked again after a restart, with its options, and the banner has it" (renderer part)
test("a reload folds the Goal's open question, with its detail, out of the journal", async () => {
  providerTurn = async (args, emit) => {
    for (const event of tool("commandExecution")) emit(event);
    const goal = svc.getGoal(CODEX);
    await (args.registry as ToolRegistry).executeTool("wait_for_user", {
      goalId: goal.goalId,
      revision: goal.revision,
      level: "preference",
      question: "迁移前要先定数据库。",
      questions: [
        {
          id: "db",
          question: "用哪个数据库？",
          options: [{ label: "Postgres" }, { label: "SQLite" }],
        },
      ],
    });
  };
  await svc.send(CODEX, { text: "做迁移", goal: { objective: "迁移" } });
  const v = await show(journal());
  const goals = v.items().filter((i) => i.type === "goal");
  const waiting = goals.filter((g) => g.waitingForUser);
  expect(waiting.at(-1)).toMatchObject({
    waitingForUser: { text: "迁移前要先定数据库。" },
    waitingForUserDetail: {
      level: "preference",
      questions: [{ id: "db", question: "用哪个数据库？" }],
    },
  });
  // The Goal is not shown as paused, and the question and options are visible.
  expect(goals.at(-1)?.paused).not.toBe(true);
  expect(v.text()).toContain("迁移前要先定数据库。");
  expect(v.text()).toContain("用哪个数据库？");
  expect(v.text()).toContain("Postgres");
  expect(v.text()).toContain("SQLite");
});
