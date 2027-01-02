import { expect, test } from "bun:test";
import { ChatSession } from "./chat-session.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { TeamCoordination } from "../session/team-coordination.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { BUILTIN_TOOLS } from "../tool-system/builtin/index.js";
import { teamControlTool } from "../tool-system/builtin/team-control.js";
import { resolveModelToolCall } from "../tool-system/resolve-model-tool-call.js";
import type { RunToolSurface } from "../tool-system/run-tool-surface.js";
import type { ToolContext } from "../tool-system/context.js";

/** What the Host is told is tested over a real dispatch, in team-lead-turns.test.ts. */
const unrecorded = { asked() {}, answered() {} };

function setup() {
  const gate = Promise.withResolvers<void>();
  const received: string[] = [];
  const engine = createFakeEngine({
    async run(task) {
      received.push(task);
      if (task === "busy") await gate.promise;
      return {
        text: "done",
        reason: "completed",
        sessionId: "peer",
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });
  const peer = new ChatSession({ id: "peer", engine });
  const lead = new TeamCoordination();
  const mailbox = new NotificationQueue();
  let current = true;
  function enqueue(id: string, message: string) {
    const input = {
      sourceSessionId: "lead",
      message,
      catalog: [],
      target: { sessionId: "peer", title: "Peer", workspaceRoot: "/project" },
    };
    const line = lead.bind(
      input,
      unrecorded,
    )({
      messageId: id,
      current: () => current,
      publish: (note) => mailbox.enqueue(note),
      queue: peer.teamQueueHandle(
        () => line.contact,
        (text) => {
          input.message = text;
        },
      ),
    });
    const turn = peer.enqueueTurn(message, { trigger: "host_message", teamContact: line.contact });
    void turn.then(line.close, line.close);
    return { line, turn, input };
  }
  return {
    lead,
    peer,
    enqueue,
    received,
    gate,
    mailbox,
    revoke() {
      current = false;
    },
  };
}

test("a lead can edit and withdraw only its own unstarted messages, preserving user input and order", async () => {
  const { lead, peer, enqueue, received, gate } = setup();
  const busy = peer.enqueueTurn("busy", {});
  const first = enqueue("one", "version one");
  const user = peer.enqueueTurn("private", { clientMessageId: "id" });
  const other = enqueue("two", "drop me");
  const [one, two] = lead.pending().queued;
  expect(lead.pending().queued.map((item) => item.message_id)).toEqual(["one", "two"]);
  expect(() => lead.change("id", one!.revision)).toThrow();
  expect(() => new TeamCoordination().change("one", one!.revision)).toThrow();
  lead.change("one", one!.revision, "revised");
  expect(first.input.message).toBe("revised");
  expect(() => lead.change("one", one!.revision, "stale")).toThrow();
  const version = lead.pending().queued[0]!.revision;
  lead.append("one", version, "keep QA");
  expect(() => lead.append("one", version, "stale")).toThrow();
  lead.change("two", two!.revision);
  await expect(other.turn).rejects.toMatchObject({ name: "AbortError" });
  gate.resolve();
  await Promise.all([busy, first.turn, user]);
  expect(received).toEqual(["busy", "revised\n\n【补充要求】\nkeep QA", "private"]);
  expect(lead.pending().queued).toEqual([]);
  expect(() => lead.change("one", version)).toThrow();
});

test("internal replies are once-only, independent of progress, user approvals and other leads", async () => {
  const { lead, enqueue, gate, mailbox, revoke } = setup();
  const { line, turn } = enqueue("active", "busy");
  expect(lead.pending().queued).toHaveLength(0);
  const member = { teamControl: { role: "member", contact: line.contact } } as ToolContext;
  const supervisor = { teamControl: { role: "lead", channel: lead } } as ToolContext;
  expect(await teamControlTool({ action: "pending" }, member)).toContain("Error:");
  expect(await teamControlTool({ action: "ask", message: "leak" }, supervisor)).toContain("Error:");
  await line.contact("report", "first check");
  const reply = line.contact("ask", "which interface?");
  const id = lead.pending().questions[0]!.request_id;
  const notices = mailbox.getSnapshot("lead");
  expect(notices).toHaveLength(2);
  expect(notices.some((note) => note.correlationId === "active")).toBe(false);
  expect(() => new TeamCoordination().reply(id, "fake")).toThrow();
  expect(() => lead.reply("active", "fake")).toThrow();
  expect(
    await teamControlTool({ action: "reply", request_id: id, message: "v4" }, supervisor),
  ).toContain("delivered");
  expect(await reply).toContain("not user authorization");
  expect(() => lead.reply(id, "reuse")).toThrow();
  const controller = new AbortController();
  const aborted = line.contact("ask", "follow up", controller.signal);
  controller.abort();
  await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
  expect(lead.pending().questions).toHaveLength(0);
  const waiting = line.contact("ask", "open");
  const pending = lead.pending().questions[0]!.request_id;
  revoke();
  expect(() => lead.reply(pending, "stale")).toThrow();
  lead.close();
  expect(await waiting).toContain("closed");
  await expect(line.contact("report", "late")).rejects.toThrow();
  gate.resolve();
  await turn;
});

test("the coordination timer, not the registry default, bounds a member's question", () => {
  const surface = { isEligible: () => true, isCallable: () => true } as unknown as RunToolSurface;
  const resolved = resolveModelToolCall(
    {
      id: "ask",
      toolName: "CallTool",
      args: { name: "TeamControl", args: { action: "ask", message: "which interface?" } },
    },
    surface,
  );
  // The executor looks the timeout up by this name, so a wrapped call gets the same one.
  const name = "call" in resolved ? resolved.call.toolName : undefined;
  expect(name).toBe("TeamControl");
  expect(
    BUILTIN_TOOLS.find(({ definition }) => definition.name === name)?.definition.timeoutMs,
  ).toBe(0);
});

test.each(["session", "turn"] as const)(
  "stopping the lead's %s releases the members waiting for its reply",
  async (scope) => {
    const started = Promise.withResolvers<void>();
    let channel: TeamCoordination | undefined;
    const engine = createFakeEngine({
      async run(_task, options) {
        channel = options.teamCoordination;
        started.resolve();
        await new Promise((_, reject) =>
          options.signal!.addEventListener("abort", () => reject(options.signal!.reason)),
        );
        throw Error("unreachable");
      },
    });
    const session = new ChatSession({ id: "lead", engine });
    const turn = session.enqueueTurn("coordinate", { clientMessageId: "input" });
    await started.promise;
    const epoch = session.cancellationEpoch;
    const line = channel!.bind(
      {
        sourceSessionId: "lead",
        target: { sessionId: "peer", title: "Peer", workspaceRoot: "/project" },
      },
      unrecorded,
    )({
      messageId: "order",
      queue: { snapshot: () => undefined, change: () => false },
      current: () => session.cancellationEpoch === epoch,
      publish: () => {},
    });
    let answer: string | undefined;
    const waiting = line.contact("ask", "which interface?").then((text) => (answer = text));
    if (scope === "session") session.cancel();
    else expect(session.cancelActiveTurn("input")).toBe(true);
    await turn;
    await Bun.sleep(0);
    expect(answer).toContain("Request closed");
    await waiting;
    await expect(line.contact("report", "late")).rejects.toThrow("Assignment closed.");
  },
);
