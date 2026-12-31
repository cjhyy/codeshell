import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runMimiGatewayTurn, type MimiGatewayTurnDeps } from "./mimi-gateway-turn.js";
import type { MimiGatewayInput } from "./mimi-gateway-turn-contract.js";
import type { PetDispatchCommand, PetDispatchResult } from "./pet-dispatch-service.js";
import type { MimiChatEntryInput } from "../browser/mimi-chat.js";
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
    },
    promptHash: (text) => createHash("sha256").update(text).digest("hex"),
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
  expect(effects.slice(0, 4)).toEqual(["owner:" + id, "submitted", "sent", "turn:" + id]);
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

  // A foreign-looking id is replaced; an IM origin is refused.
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

test("a phone can send a staged attachment alone, scoped to the current Mimi Session", async () => {
  const { commands, owners, effects, deps } = fixture({
    ok: true,
    type: "chat",
    result: { text: "received" },
    petSessionId: "pet-local",
  });
  const file = {
    sessionId: "pet-local",
    kind: "image",
    origin: "mobile",
    originalName: "photo.png",
    path: "photo.png",
    absPath: "/fixture/photo.png",
    mime: "image/png",
  } as MimiGatewayInput["attachments"][number];
  const phone: MimiGatewayInput = {
    message: "",
    sessionId: "pet-local",
    attachments: [file],
    entrance: "mobile-app",
    clientMessageId: "mobile-12345678",
  };
  for (const invalid of [
    { ...phone, attachments: [{ ...file, sessionId: "foreign" }] },
    { ...phone, attachments: [{ ...file, origin: "im-gateway" as const }] },
    { ...phone, attachments: [{ ...file, kind: "directory" as const }] },
    { ...phone, handoff: "forged" },
    { ...phone, typingRequestId: "forged" },
  ])
    await expect(runMimiGatewayTurn(invalid, deps)).rejects.toThrow();
  expect(effects).toEqual([]);
  await runMimiGatewayTurn(phone, deps);
  expect(owners[0]).toMatchObject({
    from: "phone",
    text: "",
    attachments: [{ kind: "image", path: file.absPath, name: file.originalName, mime: file.mime }],
  });
  expect(commands[0]).toMatchObject({ entrance: "mobile-app", attachments: [file], message: "" });
  expect(effects).toEqual(["owner:mobile-12345678", "submitted", "sent", "turn:mobile-12345678"]);
});
