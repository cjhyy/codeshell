import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalSession } from "@cjhyy/code-shell-session-client";
import { notificationQueue } from "@cjhyy/code-shell-core/internal";
import React, { act } from "react";
import { flush, mount, plainText } from "../../../../tests/render-fixtures.js";
import { forceRedraw } from "../render/index.js";
import { App } from "./App.js";
import { chatStore } from "./store.js";

const sid = "terminal-prompt";
const down = "\x1b[B";
let request: Parameters<LocalSession["onApprovalRequest"]>[0];
let resolve: Parameters<LocalSession["onApprovalResolved"]>[0];
let h: ReturnType<typeof mount>;
let finish: () => void;
let decision: Promise<void> | undefined;
let stream: Parameters<LocalSession["onStreamEvent"]>[0];
const calls: unknown[][] = [];
const tasks: string[] = [];
const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const original = env.IS_REACT_ACT_ENVIRONMENT;

function interact(fn: () => void) {
  return act(async () => {
    fn();
    await flush();
  });
}

function key(input: string) {
  return interact(() => h.stdin.write(input));
}

function prompt(id: string, command = "echo " + id) {
  return interact(() =>
    request(
      id,
      {
        toolName: "Bash",
        args: { command },
        description: "Preview",
        riskLevel: "medium",
      },
      { sessionId: sid },
    ),
  );
}

function screen() {
  h.frames.length = 0;
  forceRedraw({ stdout: h.stdout as NodeJS.WriteStream });
  return plainText(h);
}

beforeEach(async () => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
  calls.length = tasks.length = 0;
  const client = {
    onStreamEvent(handler: typeof stream) { stream = handler; },
    offStreamEvent() {},
    offApprovalRequest() {},
    offApprovalResolved() {},
    onApprovalRequest(handler: typeof request) {
      request = handler;
    },
    onApprovalResolved(handler: typeof resolve) {
      resolve = handler;
    },
    async goalGetState() {
      return null;
    },
    async cancel() {},
    async approve(...args: unknown[]) {
      calls.push(args);
      await decision;
    },
    run(input: { task: string }, _sid: string, onResponse: () => void) {
      tasks.push(input.task);
      stream({ sessionId: sid, event: {
        type: "session_started", sessionId: sid, runId: "run-" + tasks.length, promptTokens: 0,
      } });
      return new Promise((done) => {
        finish = () => {
          onResponse();
          done({ sessionId: sid, text: "ok", reason: "completed", turnCount: 1 });
        };
      });
    },
  } as unknown as LocalSession;
  await interact(() => {
    h = mount(
      <App
        client={client}
        model="test-model"
        effort="medium"
        maxTurns={4}
        cwd="/tmp"
        maxContextTokens={16000}
        sessionId={sid}
        prefill="first"
      />,
      { columns: 110, rows: 60 },
    );
  });
});

afterEach(async () => {
  try {
    await interact(() => h.unmount());
    notificationQueue.drainAll(sid);
    chatStore.clear();
  } finally {
    if (original === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
    else env.IS_REACT_ACT_ENVIRONMENT = original;
  }
});

test("typing into chat cannot approve an arriving tool request", async () => {
  await prompt("A");
  for (const c of "apply123\r") await key(c);
  expect(calls).toEqual([]);
  expect(screen()).toContain("echo A");
  await key(down);
  await key("\r");
  expect(calls).toEqual([[sid, "A", { approved: true, always: false, scope: "once" }]]);
});

test("a decision stays locked until confirmation, then a refusal permits a fresh selection", async () => {
  const pending = Promise.withResolvers<void>();
  decision = pending.promise;
  try {
    await prompt("held");
    await key(down);
    await key("\r");
    await key("\r");
    expect(calls).toHaveLength(1);
    expect(screen()).toContain("Waiting for Host confirmation");
    await interact(() => pending.reject(Error("Delivery rejected")));
    expect(screen()).toContain("echo held");
    decision = undefined;
    await key(down);
    await key("\r");
    expect(calls).toHaveLength(2);
    expect(screen()).not.toContain("echo held");
  } finally {
    decision = undefined;
  }
});

test("parallel requests retain order and each requires a fresh selection", async () => {
  await prompt("A");
  await key(down);
  await key(down);
  await prompt("B");
  await prompt("B");
  await key("\r");
  expect(calls).toEqual([[sid, "A", { approved: true, always: true, scope: "session" }]]);
  expect(screen()).toContain("echo B");
  await key("\r");
  expect(calls).toHaveLength(1);
  await key("\x1b[27u");
  expect(calls[1]).toMatchObject([sid, "B", { approved: false }]);
  expect(screen()).not.toContain("echo B");
});

test("a child permission does not take the keyboard from an open question", async () => {
  await interact(() =>
    request(
      "q",
      {
        toolName: "__ask_user__",
        description: "database?",
        riskLevel: "low",
        args: {
          options: [
            { label: "SQLite", description: "local" },
            { label: "Postgres", description: "server" },
          ],
        },
      },
      { sessionId: sid },
    ),
  );
  await prompt("child");
  await key(down);
  await key("\r");
  expect(calls).toEqual([]);
  await key("\r");
  expect(calls).toEqual([[sid, "q", { approved: true, answer: "Postgres" }]]);
  expect(screen()).toContain("echo child");
});

test("a withdrawn request disappears, including when waiting behind another", async () => {
  await prompt("A");
  await prompt("B");
  await interact(() => resolve({ sessionId: sid, requestId: "B", status: "cancelled" }));
  await interact(() => resolve({ sessionId: "elsewhere", requestId: "A", status: "expired" }));
  expect(screen()).toContain("echo A");
  await interact(() => resolve({ sessionId: sid, requestId: "A", status: "expired" }));
  expect(screen()).not.toContain("Do you want to proceed?");
  expect(calls).toEqual([]);
});

test("terminal controls in a preview are displayed literally", async () => {
  await prompt("A", "echo \x1b[34mblue \u202eend");
  expect(screen()).toContain("echo \\u001b[34mblue \\u202eend");
});

test("a background completion cannot consume the next queued chat message", async () => {
  await key("\r");
  await key("second");
  await key("\r");
  await interact(() =>
    notificationQueue.enqueue(
      {
        agentId: "a",
        description: "background",
        status: "completed",
        finalText: "done",
        enqueuedAt: 1,
      },
      sid,
    ),
  );
  await interact(finish);
  expect(tasks).toEqual(["first", "second"]);
  await interact(finish);
  expect(tasks).toEqual(["first", "second"]);
  expect(notificationQueue.getSnapshot(sid)).toHaveLength(1);
});

test.each(["\x1b[27u", "\x03"])(
  "Stop holds local drafts for explicit resume (%j)",
  async (stop) => {
    await key("\r");
    await key("second");
    await key("\r");
    const late = finish;
    await key(stop);
    await interact(late);
    expect(tasks).toEqual(["first"]);
    expect(screen()).toContain("/queue resume");
    await key("/queue resume");
    await key("\r");
    expect(tasks).toEqual(["first", "second"]);
    await interact(finish);
  },
);

test("a repeated Escape holds a draft only once", async () => {
  await key("\r");
  await key("paused");
  await key("\r");
  await key("\x1b[27u\x1b[27u");
  await interact(finish);
  await key("/queue resume");
  await key("\r");
  await interact(finish);
  expect(tasks).toEqual(["first", "paused"]);
});

test("force takes priority over ordinary drafts", async () => {
  await key("\r");
  for (const input of ["next", "/force urgent"]) {
    await key(input);
    await key("\r");
  }
  await interact(finish);
  expect(tasks).toEqual(["first", "urgent"]);
  await interact(finish);
  expect(tasks).toEqual(["first", "urgent", "next"]);
  await interact(finish);
});

test("clearing paused drafts never submits them", async () => {
  await key("\r");
  await key("held");
  await key("\r");
  await key("\x1b[27u");
  await key("/queue clear");
  await key("\r");
  await key("new");
  await key("\r");
  await interact(finish);
  expect(tasks).toEqual(["first", "new"]);
});
