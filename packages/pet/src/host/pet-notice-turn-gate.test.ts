import { expect, test } from "bun:test";
import { PET_NOTICE_ACT_ACTION } from "../index.protocol.js";
import type { HostActionHandler } from "./host-contracts.js";
import { wireMimiNoticeTools, type MimiNoticeToolsDeps } from "./pet-mimi-notice-tools.js";
import type { NoticeActionRequest } from "./pet-notice-actions.js";
import { withNoticeTurn } from "./pet-notice-turn-gate.js";

const MIMI = "s-mimi";
const CALL = { ref: "AAAAAAAAAAAA", action: "reply", text: "用方案二" };

test("a notice acted on from the owner's own chat says so; no other turn does", async () => {
  const acted: NoticeActionRequest[] = [];
  let act!: HostActionHandler;
  const tools = wireMimiNoticeTools({
    bridge: {
      setHostActionHandler: (action, handler) => {
        if (action === PET_NOTICE_ACT_ACTION) act = handler;
        return () => {};
      },
    },
    isMimiSession: (id) => id === MIMI,
    isOwnerConversation: (channel, target) => channel === "wechat" && target === "owner-dm",
    noticeActions: () => ({
      noticeState: async () => ({ open: [], answered: [] }),
      actOnNotice: async (request) => {
        acted.push(request);
        return "ok";
      },
    }),
  } as Partial<MimiNoticeToolsDeps> as MimiNoticeToolsDeps);
  const turn = (extra: Partial<Parameters<typeof withNoticeTurn>[1]>, args: object = CALL) =>
    withNoticeTurn(
      tools.turnGate,
      { type: "chat", message: "用方案二", clientMessageId: "m", ...extra },
      { sessionId: MIMI, profileParams: { hostActions: ["noticeTriggerMutation"] } },
      () => act(MIMI, args as Record<string, unknown>),
    );
  const source = {
    kind: "im-gateway" as const,
    channel: "wechat",
    target: "owner-dm",
    senderId: "u1",
    isDirectMessage: true,
  };
  await turn({ source });
  await turn({});
  const request = { code: CALL.ref, action: "reply" as const, text: CALL.text };
  expect(acted).toEqual([{ ...request, fromOwner: true }, request]);

  // Someone else's chat, a group, and a turn the Host woke by itself never act.
  for (const extra of [
    { source: { ...source, target: "someone" } },
    { source: { ...source, isDirectMessage: false } },
    { source, hostWake: true as const },
  ])
    await expect(turn(extra as Parameters<typeof turn>[0])).rejects.toThrow("owner's turn");
  // Mimi cannot claim it in her call.
  await expect(turn({}, { ...CALL, fromOwner: true })).rejects.toThrow("invalid notice action");
  expect(acted).toHaveLength(2);
});
