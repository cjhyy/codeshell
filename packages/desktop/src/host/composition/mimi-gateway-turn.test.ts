import { expect, test } from "bun:test";
import { runMimiGatewayTurn, type MimiGatewayTurnDeps } from "./mimi-gateway-turn.js";
import {
  MobileMimiReplies,
  sendMobileMimiMessage,
} from "../../main/mobile-remote/mimi-entrance.js";
import type { MimiGatewayInput } from "../../shared/mimi-gateway-turn.js";
import type { PetDispatchCommand, PetDispatchResult } from "../../main/pet/pet-dispatch-service.js";
import type { MimiChatEntryInput } from "../../shared/mimi-chat.js";
import type { MimiTurnEnd } from "./mimi-chat.js";

const input: MimiGatewayInput = {
  message: " owner's request ",
  handoff: "trusted handoff",
  sessionId: "pet-local",
  attachments: [],
  origin: {
    channel: "fixture",
    target: "private",
    senderId: "owner",
    messageId: "7",
    isDirectMessage: true,
    capabilities: {
      inbound: { text: true, attachments: [] },
      outbound: { text: true, button: "link", attachments: [] },
    },
  },
};
function fixture(result: PetDispatchResult) {
  const commands: PetDispatchCommand[] = [],
    owners: Omit<MimiChatEntryInput, "who" | "kind">[] = [],
    turns: { answers: string; progress: boolean; text?: string; failed?: boolean }[] = [],
    effects: string[] = [];
  const deps: MimiGatewayTurnDeps = {
    manager: {
      getSessionId: async () => "pet-local",
      dispatch: async (command) => {
        commands.push(command);
        return result;
      },
    },
    native: {
      submitted: async () => {
        effects.push("submitted");
      },
      attachmentsSent: async () => {
        effects.push("sent");
      },
      dispatched: async () => {
        effects.push("dispatched");
      },
    },
    render: async ({ baseText }) => ({ text: baseText + " (enriched)", attachments: [] }),
    chat: {
      owner: async (entry) => {
        owners.push(entry);
        effects.push("owner:" + entry.id);
      },
      finishTurn: async (end: MimiTurnEnd) => {
        const failed = "thrown" in end.result;
        const text =
          failed || !end.result.ok || end.result.type !== "chat"
            ? undefined
            : (await end.render(end.result)).text;
        turns.push({
          answers: end.answers,
          progress: end.progress,
          ...(text !== undefined && { text }),
          ...(failed && { failed }),
        });
        effects.push("turn:" + end.answers);
      },
      updateQuietly: async () => {},
    },
  };
  return { commands, owners, turns, effects, deps };
}
test("an IM message is in the chat before Mimi starts, and her reply is what the channel gets", async () => {
  const { commands, owners, turns, effects, deps } = fixture({
    ok: true,
    type: "chat",
    result: {},
    petSessionId: "pet-local",
    authoritativeReply: "Confirmed",
  });
  const first = await runMimiGatewayTurn(input, deps);
  await runMimiGatewayTurn(input, deps);
  expect(first.text).toBe("Confirmed (enriched)");
  expect(commands[0]).toMatchObject({
    type: "chat",
    message: "trusted handoff",
    source: { channel: "fixture", senderId: "owner", target: "private" },
  });
  const id = owners[0]!.id;
  expect(owners[0]).toEqual({ id, text: "owner's request", from: "fixture" });
  // A redelivered platform message keeps its id: the chat adds it once.
  expect(owners[1]!.id).toBe(id);
  expect(turns[0]).toEqual({ answers: id, progress: false, text: first.text });
  expect(effects.slice(0, 5)).toEqual([
    "owner:" + id,
    "submitted",
    "dispatched",
    "sent",
    "turn:" + id,
  ]);
  await runMimiGatewayTurn({ ...input, origin: { ...input.origin!, target: "second" } }, deps);
  expect(owners[2]!.id).not.toBe(id);
});
test("foreign staged files are refused before anything is written; a steered input adds no reply", async () => {
  const { commands, owners, turns, effects, deps } = fixture({
    ok: true,
    type: "chat",
    result: {},
    petSessionId: "pet-local",
    suppressReply: true,
  });
  await expect(runMimiGatewayTurn({ ...input, sessionId: "pet-retired" }, deps)).rejects.toThrow(
    "Session changed",
  );
  await expect(
    runMimiGatewayTurn(
      {
        ...input,
        attachments: [{ sessionId: "foreign" } as MimiGatewayInput["attachments"][number]],
      },
      deps,
    ),
  ).rejects.toThrow("Session changed");
  expect(commands).toEqual([]);
  expect(effects).toEqual([]);
  expect(await runMimiGatewayTurn(input, deps)).toEqual({
    text: "",
    petSessionId: "pet-local",
    reason: "steered",
    suppressReply: true,
  });
  expect(owners).toHaveLength(1);
  expect(turns).toEqual([]);
});

test("a refused or failed IM turn still answers the owner's message in the chat", async () => {
  const { owners, turns, deps } = fixture({ ok: false, code: "worker-error", message: "down" });
  await expect(runMimiGatewayTurn(input, deps)).rejects.toThrow("down");
  expect(turns).toEqual([{ answers: owners[0]!.id, progress: false, failed: true }]);
  deps.manager.dispatch = async () => {
    throw new Error("lost");
  };
  await expect(runMimiGatewayTurn(input, deps)).rejects.toThrow("lost");
  expect(turns).toHaveLength(2);
});

test("keeps otherwise identical platform message ids separate across accounts and threads", async () => {
  const { commands, deps } = fixture({
    ok: true,
    type: "chat",
    result: {},
    petSessionId: input.sessionId,
  });
  const ids: string[] = [];
  for (const [accountId, threadId] of [
    ["a", "one"],
    ["b", "one"],
    ["a", "two"],
    ["a", "one"],
  ] as const) {
    await runMimiGatewayTurn({ ...input, origin: { ...input.origin!, accountId, threadId } }, deps);
    const command = commands.at(-1)!;
    expect(command).toMatchObject({ type: "chat", source: { accountId, threadId } });
    if (command.type !== "chat") throw new Error("missing manager input");
    ids.push(command.clientMessageId!);
  }
  expect(ids[3]).toBe(ids[0]);
  expect(new Set(ids).size).toBe(3);
});

test("passes the live reply handle only to the internal admission callback", async () => {
  const { commands, deps } = fixture({ ok: false, code: "invalid-command" });
  const admitted: string[] = [];
  const id = "0e30a9a8-0863-4a79-bc71-f4a9be880832";
  await expect(
    runMimiGatewayTurn(
      { ...input, typingRequestId: id },
      {
        ...deps,
        admitTyping(handle, origin) {
          admitted.push(handle + ":" + origin.target);
        },
      },
    ),
  ).rejects.toThrow();
  expect(admitted).toEqual([]);
  const command = commands[0];
  expect(command?.type).toBe("chat");
  if (command?.type !== "chat") throw Error("Missing chat admission");
  expect(JSON.stringify(command)).not.toContain(id);
  command.onAdmitted?.();
  expect(admitted).toEqual([id + ":" + input.origin!.target]);
});

test("a phone app turn is not an IM route: no source, its own id, and desktop-style rows", async () => {
  const { commands, owners, turns, deps } = fixture({
    ok: true,
    type: "chat",
    result: { text: "Mimi says hi" },
    petSessionId: "pet-local",
    hostActions: [{ kind: "memory", payload: {}, ok: true }],
  });
  const phone: MimiGatewayInput = {
    message: " hello ",
    sessionId: "pet-local",
    attachments: [],
    entrance: "mobile-app",
    clientMessageId: "mobile-0123456789",
  };
  const reply = await runMimiGatewayTurn(phone, deps);
  expect(reply).toEqual({ text: "Mimi says hi (enriched)", petSessionId: "pet-local" });
  expect(commands).toEqual([
    {
      type: "chat",
      message: " hello ",
      clientMessageId: "mobile-0123456789",
      entrance: "mobile-app",
    },
  ]);
  expect(owners[0]).toEqual({ id: "mobile-0123456789", text: "hello", from: "phone" });
  expect(turns[0]).toEqual({
    answers: "mobile-0123456789",
    progress: true,
    text: "Mimi says hi (enriched)",
  });

  // A foreign-looking id is replaced; an IM origin or attachments are refused.
  await runMimiGatewayTurn({ ...phone, clientMessageId: "im:wechat:forged" }, deps);
  expect((commands[1] as { clientMessageId?: string }).clientMessageId).toMatch(/^mobile-/);
  await expect(runMimiGatewayTurn({ ...phone, origin: input.origin }, deps)).rejects.toThrow();
  expect(commands).toHaveLength(2);
});

test("a phone message merged into a running turn returns no reply of its own", async () => {
  const { turns, deps } = fixture({
    ok: true,
    type: "chat",
    result: { text: "", reason: "steered" },
    petSessionId: "pet-local",
    suppressReply: true,
  });
  const reply = await runMimiGatewayTurn(
    { message: "also", sessionId: "pet-local", attachments: [], entrance: "mobile-app" },
    deps,
  );
  expect(reply).toMatchObject({ text: "", suppressReply: true, reason: "steered" });
  expect(turns).toEqual([]);
});

test("a phone message merged into a running turn gets that turn's final reply", async () => {
  const { turns, deps } = fixture({
    ok: true,
    type: "chat",
    result: { text: "", reason: "steered" },
    petSessionId: "pet-local",
    suppressReply: true,
  });
  const taken: string[] = [];
  let finishLeader!: (result: PetDispatchResult) => void;
  deps.manager.takeAbsorbingTurn = (id) => {
    taken.push(id);
    return new Promise((resolve) => {
      finishLeader = resolve;
    });
  };
  const phone: MimiGatewayInput = {
    message: "also",
    sessionId: "pet-local",
    attachments: [],
    entrance: "mobile-app",
    clientMessageId: "mobile-merged-0001",
  };
  const reply = runMimiGatewayTurn(phone, deps);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(taken).toEqual(["mobile-merged-0001"]);
  finishLeader({
    ok: true,
    type: "chat",
    petSessionId: "pet-local",
    result: { text: "both done" },
  });
  expect(await reply).toEqual({
    text: "both done (enriched)",
    petSessionId: "pet-local",
    reason: "steered",
  });
  // The absorbing turn's own caller writes its rows; this message adds none.
  expect(turns).toEqual([]);

  // A failed or reply-less absorbing turn leaves the merged message without text.
  deps.manager.takeAbsorbingTurn = () => Promise.reject(new Error("worker lost"));
  expect(await runMimiGatewayTurn(phone, deps)).toMatchObject({ text: "", suppressReply: true });
  deps.manager.takeAbsorbingTurn = async () => ({
    ok: true,
    type: "chat",
    petSessionId: "pet-local",
    result: { text: "" },
    suppressReply: true,
  });
  expect(await runMimiGatewayTurn(phone, deps)).toMatchObject({ text: "", suppressReply: true });
});

test("phone entrance: new phones get an early acknowledgement, old phones the full reply", async () => {
  const calls: Array<{ message: string; clientMessageId?: string }> = [];
  let finish!: (reply: { text: string; suppressReply?: boolean }) => void;
  const chat = (message: string, app?: { clientMessageId?: string; accepted?(): void }) => {
    calls.push({ message, ...(app?.clientMessageId && { clientMessageId: app.clientMessageId }) });
    app?.accepted?.();
    return new Promise<{ text: string; suppressReply?: boolean }>((resolve) => {
      finish = resolve;
    });
  };
  const deps = { chat, mimiSessionId: async () => "pet-local" };
  expect(
    await sendMobileMimiMessage(
      { message: "hi", ack: "accepted", clientMessageId: "mobile-0123456789" },
      deps,
    ),
  ).toEqual({ text: "", queued: false, accepted: true, sessionId: "pet-local" });
  expect(calls[0]).toEqual({ message: "hi", clientMessageId: "mobile-0123456789" });
  finish({ text: "late" });

  // An older phone (no ack) still waits for the turn's own text.
  const legacy = sendMobileMimiMessage({ message: "hi" }, deps);
  finish({ text: "Mimi reply" });
  expect(await legacy).toEqual({ text: "Mimi reply", queued: false });
});

test("phone entrance: a failure before acceptance is reported, a later one is not", async () => {
  const late: unknown[] = [];
  await expect(
    sendMobileMimiMessage(
      { message: "hi", ack: "accepted" },
      {
        chat: async () => {
          throw new Error("Mimi Pet 尚未就绪");
        },
        mimiSessionId: async () => undefined,
      },
    ),
  ).rejects.toThrow("尚未就绪");
  const reply = await sendMobileMimiMessage(
    { message: "hi", ack: "accepted" },
    {
      chat: (_message, app) => {
        app?.accepted?.();
        return Promise.reject(new Error("worker lost"));
      },
      mimiSessionId: async () => undefined,
      onLateFailure: (error) => late.push(error),
    },
  );
  expect(reply).toEqual({ text: "", queued: false, accepted: true });
  await Promise.resolve();
  expect(late).toHaveLength(1);
});

test("phone entrance: an accepted turn reports when Mimi answered or failed, never for a queued reply", async () => {
  const outcomes: string[] = [];
  const run = (result: Promise<{ text: string; suppressReply?: boolean }>, ack?: "accepted") =>
    sendMobileMimiMessage(
      { message: "hi", ack, clientMessageId: "mobile-fixture-1" },
      {
        chat: (_message, app) => {
          app?.accepted?.();
          return result;
        },
        mimiSessionId: async () => undefined,
        settled: (outcome) => outcomes.push(outcome),
      },
    );
  let answer!: (value: { text: string }) => void;
  await run(new Promise((resolve) => (answer = resolve)), "accepted");
  expect(outcomes).toEqual([]);
  answer({ text: "done" });
  await Bun.sleep(0);
  expect(outcomes).toEqual(["mimiReply"]);
  await run(Promise.reject(new Error("worker lost")), "accepted");
  await run(Promise.resolve({ text: "", suppressReply: true }), "accepted");
  // An old phone waits on the request itself: nothing to notify.
  await run(Promise.resolve({ text: "inline" }));
  await Bun.sleep(0);
  expect(outcomes).toEqual(["mimiReply", "mimiFailed"]);
});

test("phone entrance: an accepted turn's final text stays available for the fallback lookup", async () => {
  const replies = new MobileMimiReplies();
  let finish!: (reply: { text: string; suppressReply?: boolean }) => void;
  const deps = {
    chat: (_message: string, app?: { accepted?(): void }) => {
      app?.accepted?.();
      return new Promise<{ text: string; suppressReply?: boolean }>((resolve) => {
        finish = resolve;
      });
    },
    mimiSessionId: async () => "pet-local",
    replies,
  };
  const id = "mobile-0123456789";
  expect(
    await sendMobileMimiMessage({ message: "hi", ack: "accepted", clientMessageId: id }, deps),
  ).toMatchObject({ text: "", accepted: true });
  expect(replies.lookup(id)).toEqual({ status: "pending" });
  finish({ text: "the whole final answer" });
  await Promise.resolve();
  expect(replies.lookup(id)).toEqual({
    status: "done",
    text: "the whole final answer",
    queued: false,
  });
  expect(replies.lookup("mobile-unknown-id")).toEqual({ status: "unknown" });
  expect(replies.lookup(undefined)).toEqual({ status: "unknown" });

  // A steered/queued message has no reply of its own; a failed turn says so.
  await sendMobileMimiMessage(
    { message: "more", ack: "accepted", clientMessageId: "mobile-queued-0001" },
    deps,
  );
  finish({ text: "", suppressReply: true });
  await sendMobileMimiMessage(
    { message: "x", ack: "accepted", clientMessageId: "mobile-failed-0001" },
    {
      chat: (_message, app) => {
        app?.accepted?.();
        return Promise.reject(new Error("worker lost"));
      },
      mimiSessionId: async () => undefined,
      onLateFailure: () => {},
      replies,
    },
  );
  await Promise.resolve();
  expect(replies.lookup("mobile-queued-0001")).toEqual({ status: "done", text: "", queued: true });
  expect(replies.lookup("mobile-failed-0001")).toEqual({ status: "failed" });

  // Ids that are not the phone's own namespace are never tracked.
  await sendMobileMimiMessage({ message: "x", ack: "accepted", clientMessageId: "im:1" }, deps);
  expect(replies.lookup("im:1")).toEqual({ status: "unknown" });
});

test("phone reply fallback is bounded by count and expires settled entries", async () => {
  let now = 0;
  const replies = new MobileMimiReplies(2, 1000, () => now);
  replies.track("mobile-aaaaaaaa", Promise.resolve({ text: "a" }));
  replies.track("mobile-bbbbbbbb", Promise.resolve({ text: "b" }));
  replies.track("mobile-cccccccc", Promise.resolve({ text: "c" }));
  await Promise.resolve();
  expect(replies.lookup("mobile-aaaaaaaa")).toEqual({ status: "unknown" });
  expect(replies.lookup("mobile-cccccccc")).toMatchObject({ status: "done", text: "c" });
  now = 5000;
  expect(replies.lookup("mobile-cccccccc")).toEqual({ status: "unknown" });
});
