import { expect, test } from "bun:test";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { petChatDraft } from "./mimiChatView";
import {
  EMPTY_PET_LIVE_TURN,
  petLiveTurnEvent,
  petLiveTurnExited,
  type PetLiveTurn,
} from "./petLiveTurn";

const fold = (events: object[], state: PetLiveTurn = EMPTY_PET_LIVE_TURN) =>
  events.reduce<PetLiveTurn>((s, e, i) => petLiveTurnEvent(s, e as StreamEvent, 1000 + i), state);

test("a tool splits the turn into a progress segment and the next answer", () => {
  const state = fold([
    { type: "stream_request_start", messageId: "a" },
    { type: "text_delta", text: "先查一下" },
    { type: "tool_use_start", toolCall: { id: "t", toolName: "Sessions", args: {} } },
    { type: "tool_result", result: { id: "t", toolName: "Sessions", result: "ok" } },
    { type: "text_delta", text: "查到了" },
  ]);
  expect(petChatDraft("turn", state.messages)?.segments).toEqual([
    { text: "先查一下", progress: true },
    { text: "查到了", progress: false },
  ]);
  expect(state.messages.find((m) => m.kind === "tool")).toMatchObject({ status: "succeeded" });
});

test("a reply that is asked for again replaces what the broken-off one showed", () => {
  const state = fold([
    { type: "stream_request_start", messageId: "a" },
    { type: "text_delta", text: "先查" },
    { type: "tool_use_start", toolCall: { id: "t", toolName: "Sessions", args: {} } },
    { type: "tombstone", messageId: "a" },
    { type: "tombstone", messageId: "t" },
    { type: "stream_request_start", messageId: "a" },
    { type: "text_delta", text: "查到了" },
    {
      type: "assistant_message",
      messageId: "a",
      message: { role: "assistant", content: "查到了" },
    },
  ]);
  expect(petChatDraft("turn", state.messages)?.segments).toEqual([
    { text: "查到了", progress: false },
  ]);
  expect(state.messages.some((m) => m.kind === "tool")).toBe(false);
});

test("a tool call that was cut off goes, the text before it stays", () => {
  const state = fold([
    { type: "stream_request_start", messageId: "a" },
    { type: "text_delta", text: "先查一下" },
    { type: "tool_use_start", toolCall: { id: "t", toolName: "Sessions", args: {} } },
    { type: "tombstone", messageId: "t" },
  ]);
  expect(petChatDraft("turn", state.messages)?.segments).toEqual([
    { text: "先查一下", progress: false },
  ]);
  expect(state.messages.some((m) => m.kind === "tool")).toBe(false);
});

test("sub-agent events never enter her running turn", () => {
  const state = fold([
    { type: "stream_request_start", messageId: "a" },
    { type: "text_delta", text: "child", agentId: "x" },
    { type: "tool_use_start", agentId: "x", toolCall: { id: "c", toolName: "Bash", args: {} } },
  ]);
  expect(state.messages).toEqual([
    { kind: "assistant", id: "a", text: "", done: false, createdAt: 1000 },
  ]);
});

test("a worker exit stops streaming and fails the tool still running", () => {
  const running = fold([
    { type: "stream_request_start", messageId: "a" },
    { type: "thinking_delta", text: "hmm" },
    { type: "tool_use_start", toolCall: { id: "t", toolName: "Memory", args: {} } },
  ]);
  const exited = petLiveTurnExited(running, 5000);
  expect(exited.streamingAssistantId).toBeNull();
  expect(exited.messages.find((m) => m.kind === "tool")).toMatchObject({
    status: "failed",
    endedAt: 5000,
  });
  expect(exited.messages.every((m) => m.kind === "tool" || ("done" in m && m.done))).toBe(true);
});

test("a duplicate tool start and a turn end keep one tool and close the answer", () => {
  const state = fold([
    { type: "stream_request_start", messageId: "a" },
    { type: "tool_use_start", toolCall: { id: "t", toolName: "Gateway", args: { action: "x" } } },
    { type: "tool_use_start", toolCall: { id: "t", toolName: "Gateway", args: {} } },
    { type: "tool_use_args_delta", toolCallId: "t", args: { query: "q" } },
    { type: "turn_complete", reason: "completed" },
  ]);
  expect(state.messages.filter((m) => m.kind === "tool")).toHaveLength(1);
  expect(state.messages.find((m) => m.kind === "tool")).toMatchObject({
    args: '{"action":"x"}',
    argsLive: { query: "q" },
  });
  expect(state.streamingAssistantId).toBeNull();
});
