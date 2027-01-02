import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunSessionMessages } from "../engine/run-session-messages.js";
import type { EngineRunOptions } from "../engine/run-types.js";
import { BackgroundResultDelivery } from "../session/background-continuation.js";
import type { RouteSessionMessageInput, SessionMessageRouter } from "../session/session-message.js";
import { SessionManager } from "../session/session-manager.js";
import type { MemberContact, TeamControl } from "../session/team-coordination.js";
import type { WorkOrderPort } from "../session/work-order.js";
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
  messages: RunSessionMessages;
  send(targetSessionId: string): Promise<unknown>;
  reply(): Promise<string>;
  parked(): boolean;
  runYield: NonNullable<ToolContext["runYield"]>;
};

/** A lead whose Engines hold only their own state, as the real ones do. */
async function team() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-lead-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionManager(join(root, "sessions"));
  const { state } = store.create(root, "model", "provider", "lead");
  store.saveStateOrUpdateFields(state, {
    sessionMessagePlan: {
      teamId: "team.example",
      members: ["web", "api"],
      group: {
        name: "Release",
        leadOnly: true,
        roster: ["lead", "web", "api"].map((name) => ({ profileName: name, label: name })),
      },
    },
  });
  const mailbox = new NotificationQueue();
  const members = new Map<
    string,
    { ask: MemberContact; finish(): void; input: RouteSessionMessageInput }
  >();
  const router: SessionMessageRouter = async (input) => {
    const { messageId } = input.workOrder!.order;
    const line = input.teamPort!({
      messageId,
      queue: { snapshot: () => undefined, change: () => false },
      current: () => true,
      publish: (note) => mailbox.enqueue(note),
    });
    members.set(input.target.sessionId, {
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
      messages.setOrders({
        decide: async () => ({ status: "accepted", version: 1 }),
        notify: () => {},
      } as unknown as WorkOrderPort);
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
          const service = messages.forTurn(store, router, state, options, () =>
            runYield.request("background_notification"),
          );
          const control = messages.control(store, router, state, options, service, () => true);
          await act({
            messages,
            control,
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
  const targets = ["web", "api"].map((sessionId) => ({
    sessionId,
    title: sessionId,
    workspaceRoot: root,
  }));
  return {
    lead,
    member: (id: string) => members.get(id)!,
    engines: () => engines,
    async user(script: typeof act) {
      act = script;
      await lead.enqueueTurn("user", { sessionMessageTargets: targets });
    },
    async wake(script: typeof act) {
      act = script;
      await lead.enqueueTurn("wake", {
        injected: true,
        trigger: "background_wake",
        backgroundDelivery: new BackgroundResultDelivery(mailbox.claimResults("lead")!),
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
