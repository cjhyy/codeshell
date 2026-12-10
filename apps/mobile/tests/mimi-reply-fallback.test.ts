import { expect, test } from "bun:test";
import {
  MIMI_REPLY_PATH,
  mimiReplyPollDelay,
  mimiReplyTargets,
  pollMimiReplies,
  readMimiReply,
} from "../src/mimi-reply-fallback";
import type { MimiPendingInput } from "../src/mimi-conversation";

test("a running turn is asked again; text, nothing to show, failure and unknown settle", () => {
  expect(readMimiReply({ status: "pending" })).toBeUndefined();
  expect(readMimiReply({ status: "done", text: "final answer", queued: false })).toEqual({
    kind: "reply",
    text: "final answer",
  });
  expect(readMimiReply({ status: "done", text: "  ", queued: true })).toEqual({ kind: "none" });
  expect(readMimiReply({ status: "failed" })).toEqual({ kind: "failed" });
  expect(readMimiReply({ status: "unknown" })).toEqual({ kind: "none" });
  expect(readMimiReply(null)).toEqual({ kind: "none" });
});

test("every delivered message without a reply is looked up, not only on a failed view", () => {
  const pending: MimiPendingInput[] = [
    { clientMessageId: "mobile-a", text: "a", state: "delivered" },
    { clientMessageId: "mobile-b", text: "b", state: "sending" },
    { clientMessageId: "mobile-c", text: "c", state: "failed" },
    { clientMessageId: "mobile-d", text: "d", state: "delivered" },
    { clientMessageId: "mobile-e", text: "e", state: "delivered" },
  ];
  expect(
    mimiReplyTargets(pending, { "mobile-d": { kind: "none" } }, new Set(["mobile-e"])),
  ).toEqual(["mobile-a"]);
});

test("lookups back off and stay bounded", () => {
  const delays = [0, 1, 2, 3, 4, 5, 6, 20].map(mimiReplyPollDelay);
  expect(delays[0]).toBe(1500);
  for (let i = 1; i < delays.length; i++) expect(delays[i]!).toBeGreaterThanOrEqual(delays[i - 1]!);
  expect(Math.max(...delays)).toBe(10_000);
});

test("a polling round settles finished turns and keeps running ones", async () => {
  const paths: string[] = [];
  const replies: Record<string, unknown> = {
    "mobile-a": { status: "done", text: "Mimi's whole answer", queued: false },
    "mobile-b": { status: "pending" },
    "mobile-c": { status: "done", text: "", queued: true },
    "mobile-d": { status: "failed" },
  };
  const settled = await pollMimiReplies(
    ["mobile-a", "mobile-b", "mobile-c", "mobile-d"],
    async (path) => {
      paths.push(path);
      return replies[new URL(path, "http://x").searchParams.get("clientMessageId")!];
    },
  );
  expect(settled).toEqual({
    "mobile-a": { kind: "reply", text: "Mimi's whole answer" },
    "mobile-c": { kind: "none" },
    "mobile-d": { kind: "failed" },
  });
  expect(paths[0]).toBe(MIMI_REPLY_PATH + "?clientMessageId=mobile-a");
  await expect(
    pollMimiReplies(["mobile-a"], async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow("offline");
});
