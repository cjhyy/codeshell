import { expect, test } from "bun:test";
import {
  MIMI_REPLY_PATH,
  mimiReplyTargets,
  pollMimiReplies,
  readMimiReply,
} from "../src/mimi-reply-fallback";
import type { MimiPendingInput } from "../src/mimi-activity";

test("a running turn is asked again; done text, queue, failure and unknown settle", () => {
  expect(readMimiReply({ status: "pending" })).toBeUndefined();
  expect(readMimiReply({ status: "done", text: "final answer", queued: false })).toBe(
    "final answer",
  );
  expect(readMimiReply({ status: "done", text: "", queued: true })).toBeNull();
  expect(readMimiReply({ status: "failed" })).toBeNull();
  expect(readMimiReply({ status: "unknown" })).toBeNull();
  expect(readMimiReply(null)).toBeNull();
});

test("only delivered, unanswered inputs are polled", () => {
  const pending: MimiPendingInput[] = [
    { clientMessageId: "mobile-a", text: "a", state: "delivered" },
    { clientMessageId: "mobile-b", text: "b", state: "sending" },
    { clientMessageId: "mobile-c", text: "c", state: "failed" },
    { clientMessageId: "mobile-d", text: "d", state: "delivered" },
  ];
  expect(mimiReplyTargets(pending, { "mobile-d": null })).toEqual(["mobile-a"]);
});

test("a polling round settles finished turns and keeps running ones", async () => {
  const paths: string[] = [];
  const replies: Record<string, unknown> = {
    "mobile-a": { status: "done", text: "Mimi's whole answer", queued: false },
    "mobile-b": { status: "pending" },
    "mobile-c": { status: "done", text: "", queued: true },
  };
  const settled = await pollMimiReplies(["mobile-a", "mobile-b", "mobile-c"], async (path) => {
    paths.push(path);
    return replies[new URL(path, "http://x").searchParams.get("clientMessageId")!];
  });
  expect(settled).toEqual({ "mobile-a": "Mimi's whole answer", "mobile-c": null });
  expect(paths[0]).toBe(MIMI_REPLY_PATH + "?clientMessageId=mobile-a");
  await expect(
    pollMimiReplies(["mobile-a"], async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow("offline");
});
