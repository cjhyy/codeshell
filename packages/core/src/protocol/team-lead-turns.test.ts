import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunSessionMessages } from "../engine/run-session-messages.js";
import type { EngineRunOptions } from "../engine/run-types.js";
import { BackgroundResultDelivery } from "../session/background-continuation.js";
import type { RouteSessionMessageInput, SessionMessageRouter } from "../session/session-message.js";
import { SessionManager } from "../session/session-manager.js";
import type { MemberContact, TeamControl } from "../session/team-coordination.js";
import { deliveredReports } from "../session/work-order-dispatch.js";
import { createWorkOrderHost } from "../session/work-order.fixture.js";
import { setProjectTrustResolver } from "../settings/project-trust.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { teamControlTool } from "../tool-system/builtin/team-control.js";
import type { ToolContext, ToolRunYieldReason } from "../tool-system/context.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { sessionMessageResultNotification } from "./session-message-result.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  setProjectTrustResolver(null);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Turn = {
  control?: TeamControl;
  wake: EngineRunOptions["teamWake"];
  messages: RunSessionMessages;
  send(targetSessionId: string): Promise<unknown>;
  reply(): Promise<string>;
  parked(): boolean;
  runYield: NonNullable<ToolContext["runYield"]>;
};

/** A lead whose Engines hold only their own state, as the real ones do. */
async function team(steps?: string[][]) {
  const members = ["web", "api"];
  const host = createWorkOrderHost({ members, steps, leadOnly: true });
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-lead-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionManager(join(root, "sessions"));
  const { state } = store.create(root, "model", "provider", "lead");
  store.saveStateOrUpdateFields(state, {
    sessionMessagePlan: {
      teamId: "team.example",
      members,
      ...(steps && { steps }),
      group: {
        name: "Release",
        leadOnly: true,
        ...(steps && { steps }),
        roster: ["lead", "web", "api"].map((name) => ({ profileName: name, label: name })),
      },
    },
  });
  const mailbox = new NotificationQueue();
  const assigned = new Map<
    string,
    { ask: MemberContact; finish(): void; input: RouteSessionMessageInput }
  >();
  let inline: (() => void) | undefined;
  const router: SessionMessageRouter = async (input) => {
    const { messageId } = input.workOrder!.order;
    if (inline) {
      inline();
      input.workOrder!.finished({ status: "completed" }, true);
      return { messageId, status: "completed", result: { text: "done", reason: "completed" } };
    }
    const line = input.teamPort!({
      messageId,
      queue: { snapshot: () => undefined, change: () => false },
      current: () => true,
      publish: (note) => mailbox.enqueue(note),
    });
    assigned.set(input.target.sessionId, {
      input,
      ask: line.contact,
      finish() {
        line.close();
        mailbox.enqueue(
          sessionMessageResultNotification(input, messageId, { status: "completed", text: "done" }),
        );
      },
    });
    return { messageId, status: "queued" };
  };
  let engines = 0;
  let act: (turn: Turn) => unknown = () => {};
  const manager = new ChatSessionManager({
    runtime: {} as never,
    sessionMetadata: store,
    engineFactory() {
      engines++;
      const messages = new RunSessionMessages();
      messages.setOrders(host.port);
      return createFakeEngine({
        getSessionManager: undefined,
        prepareSessionCloseFinalization: undefined,
        getConfig: undefined,
        getPermissionMode: undefined,
        restoreSessionModel: undefined,
        dispose: async () => {},
        async run(_task, options: EngineRunOptions) {
          const pending = new Set<ToolRunYieldReason>();
          const runYield = {
            request: (reason: ToolRunYieldReason) => void pending.add(reason),
            peek: (reason: ToolRunYieldReason) => pending.has(reason),
            consume: (reason: ToolRunYieldReason) => pending.delete(reason),
          };
          const service = messages.forTurn(store, router, state, options, runYield);
          const control = messages.control(store, router, state, options, service, () => true);
          await act({
            messages,
            control,
            wake: options.teamWake,
            runYield,
            send: (targetSessionId) => service!.send({ targetSessionId, message: "draft" }),
            reply: () => {
              const id =
                control?.role === "lead"
                  ? control.channel.pending().questions[0]?.request_id
                  : undefined;
              return teamControlTool({ action: "reply", request_id: id, message: "v4" }, {
                teamControl: control,
              } as ToolContext);
            },
            parked: () => runYield.peek("background_notification"),
          });
          options.backgroundDelivery?.accept();
          return {
            text: "ok",
            reason: "completed",
            sessionId: "lead",
            turnCount: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          };
        },
      });
    },
  });
  cleanups.push(() => manager.closeAllAsync());
  const lead = await manager.getOrCreate("lead", { cwd: root, projectTrusted: true });
  const targets = members.map((sessionId) => ({
    sessionId,
    title: sessionId,
    workspaceRoot: root,
    workspaceProfile: sessionId,
  }));
  return {
    lead,
    host,
    mailbox,
    member: (id: string) => assigned.get(id)!,
    engines: () => engines,
    /** From now on members finish inside the dispatch, unless `run` throws. */
    answerInline: (run: () => void) => void (inline = run),
    async user(script: typeof act) {
      act = script;
      await lead.enqueueTurn("user", { sessionMessageTargets: targets });
    },
    async wake(script: typeof act) {
      act = script;
      const backgroundDelivery = new BackgroundResultDelivery(mailbox.claimResults("lead")!);
      const teamWake = host.wake(deliveredReports("lead", backgroundDelivery), targets);
      await lead.enqueueTurn("wake", {
        injected: true,
        trigger: "background_wake",
        backgroundDelivery,
        ...(teamWake && { teamWake }),
      });
    },
  };
}

test("a member's question outlives the replacement of the lead's Engine", async () => {
  const t = await team();
  await t.user((turn) => turn.send("web"));
  setProjectTrustResolver(() => false);
  // Asked before the swap: the lead is woken on an Engine that never saw the dispatch.
  const answer = t.member("web").ask("ask", "which interface?");
  await t.wake(async (turn) => expect(await turn.reply()).toContain("Reply delivered"));
  expect(t.engines()).toBe(2);
  expect(await answer).toContain("v4");

  // A Stop on the new Engine still reaches a member bound under the old one.
  const open = t.member("web").ask("ask", "anything else?");
  t.lead.cancel();
  expect(await open).toContain("Request closed");
});

test("a reply ends only a wake that brought nothing but private notes", async () => {
  const t = await team();
  await t.user(async (turn) => {
    await turn.send("web");
    await turn.send("api");
  });

  let answer = t.member("web").ask("ask", "first?");
  await t.wake(async (turn) => {
    expect(await turn.reply()).toContain("Reply delivered");
    expect(turn.parked()).toBe(true);
  });
  await answer;

  // The user asked something, and a reply to a member is no answer to them.
  answer = t.member("web").ask("ask", "second?");
  await t.user(async (turn) => {
    expect(await turn.reply()).toContain("Reply delivered");
    expect(turn.parked()).toBe(false);
  });
  await answer;

  // Another member's report came with the question. Nothing delivers it again.
  answer = t.member("web").ask("ask", "third?");
  t.member("api").finish();
  await t.wake(async (turn) => {
    expect(await turn.reply()).toContain("Reply delivered");
    expect(turn.parked()).toBe(false);
  });
  await answer;
});

test.each(["before", "after"] as const)(
  "a user message %s the reply keeps the woken turn going",
  async (order) => {
    const t = await team();
    await t.user((turn) => turn.send("web"));
    const answer = t.member("web").ask("ask", "which?");
    await t.wake(async (turn) => {
      if (order === "before") turn.messages.userSpoke(turn.runYield);
      expect(await turn.reply()).toContain("Reply delivered");
      if (order === "after") turn.messages.userSpoke(turn.runYield);
      expect(turn.parked()).toBe(false);
    });
    await answer;
  },
);

test("the Host hears when a member asks over the lead's own dispatch, and once when that ends", async () => {
  const t = await team();
  const heard = () => t.host.events.filter(({ kind }) => kind === "asked" || kind === "answered");
  await t.user((turn) => turn.send("web"));
  const { order } = t.member("web").input.workOrder!;
  const asked = { kind: "asked", ...order };
  const answered = { kind: "answered", ...order };

  const replied = t.member("web").ask("ask", "which interface?");
  expect(heard()).toEqual([asked]);
  await t.wake(async (turn) => expect(await turn.reply()).toContain("Reply delivered"));
  expect(await replied).toContain("v4");
  expect(heard()).toEqual([asked, answered]);

  const { setTimeout: real } = globalThis;
  // Only the ten minutes a question may stay open pass at once.
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    delay?: number,
  ) => real(run, delay === 600_000 ? 5 : delay)) as never);
  try {
    expect(await t.member("web").ask("ask", "anyone?")).toContain("No reply");
  } finally {
    timers.mockRestore();
  }
  expect(heard()).toEqual([asked, answered, asked, answered]);

  const closed = t.member("web").ask("ask", "still there?");
  t.lead.cancel();
  expect(await closed).toContain("Request closed");
  expect(heard()).toEqual([asked, answered, asked, answered, asked, answered]);
});

test.each([
  ["refused", "web", undefined, "Wait for this member's reply"],
  ["not offered in this turn", "stranger", undefined, "not in the host-authorized project list"],
  [
    "failed",
    "api",
    () => {
      throw Error("member is gone");
    },
    "member is gone",
  ],
  ["answered inline", "api", () => {}, undefined],
] as const)(
  "a dispatch that is %s after the reply keeps the woken turn going",
  async (_how, target, inline, error) => {
    const t = await team();
    await t.user((turn) => turn.send("web"));
    const answer = t.member("web").ask("ask", "which?");
    if (inline) t.answerInline(inline);
    await t.wake(async (turn) => {
      await turn.reply();
      expect(turn.parked()).toBe(true);
      const sent = turn.send(target);
      if (error) await expect(sent).rejects.toThrow(error);
      else await sent;
      expect(turn.parked()).toBe(false);
    });
    await answer;
  },
);

test("a dispatch that is on its way after the reply still lets the turn end", async () => {
  const t = await team();
  await t.user((turn) => turn.send("web"));
  const answer = t.member("web").ask("ask", "which?");
  await t.wake(async (turn) => {
    await turn.reply();
    await turn.send("api");
    expect(turn.parked()).toBe(true);
  });
  await answer;
});

test.each(["before", "after"] as const)(
  "a turn that waits for a full step %s the reply keeps waiting after a refused dispatch",
  async (order) => {
    const t = await team([["web", "api"]]);
    await t.user((turn) => turn.send("web"));
    const answer = t.member("web").ask("ask", "which?");
    await t.wake(async (turn) => {
      if (order === "before") await turn.send("api");
      await turn.reply();
      if (order === "after") await turn.send("api");
      // Every member of the step has its order, so this refusal changes nothing.
      await expect(turn.send("stranger")).rejects.toThrow("not in the host-authorized");
      expect(turn.parked()).toBe(true);
    });
    await answer;
  },
);

test("a reply lets the lead go on waiting when the wake also brought one report of an open step", async () => {
  const t = await team([["web", "api"]]);
  await t.user(async (turn) => {
    await turn.send("web");
    await turn.send("api");
  });
  const answer = t.member("web").ask("ask", "which?");
  t.member("api").finish();
  await t.wake(async (turn) => {
    expect(turn.wake).toMatchObject({ wait: true });
    await turn.reply();
    expect(turn.parked()).toBe(true);
  });
  await answer;
  // The Host counts the report as received, and the last one of the step wakes the lead for both.
  const api = t.host.orders.find(({ targetSessionId }) => targetSessionId === "api");
  expect(api).toMatchObject({ status: "completed", reported: true });
  t.member("web").finish();
  await t.wake((turn) => {
    expect(turn.wake?.wait).toBeUndefined();
    expect(turn.wake?.progress).toMatchObject({ finished: 1, total: 1, pending: [] });
    expect(turn.parked()).toBe(false);
  });
});

test("a result that is neither a note nor a report still needs the lead after its reply", async () => {
  const t = await team([["web", "api"]]);
  await t.user(async (turn) => {
    await turn.send("web");
    await turn.send("api");
  });
  const answer = t.member("web").ask("ask", "which?");
  t.member("api").finish();
  t.mailbox.enqueue({
    kind: "result",
    delivery: "idle-drain",
    correlationId: "shell-1",
    from: { sessionId: "lead", authority: "system" },
    to: { sessionId: "lead", authority: "system" },
    payload: {
      workId: "shell-1",
      workKind: "shell",
      name: "build",
      description: "build",
      status: "completed",
      finishedAt: Date.now(),
      finalText: "ok",
    },
  });
  await t.wake(async (turn) => {
    expect(turn.wake).toMatchObject({ wait: true });
    await turn.reply();
    expect(turn.parked()).toBe(false);
  });
  await answer;
});
