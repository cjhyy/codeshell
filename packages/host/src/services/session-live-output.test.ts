import { expect, test } from "bun:test";
import { createFoldState, foldEvent, sessionItemLimits } from "@cjhyy/code-shell-core/session-v2";
import {
  SessionLiveConnection,
  SessionLiveSource,
  type LiveNotice,
} from "./session-live-subscriptions.js";
import { LiveOutput } from "./session-live-output.js";
const hash = "1".repeat(64);
const outputCursor = Buffer.from(JSON.stringify({ hash, identity: "current" })).toString(
  "base64url",
);
const runId = "work",
  sessionId = "s";
const state = createFoldState(sessionId);
foldEvent(state, {
  ordinal: 1,
  event: { type: "session_started", sessionId, runId, promptTokens: 0 },
});
for (const id of ["call", "hidden"])
  foldEvent(state, {
    ordinal: 2,
    event: {
      type: "tool_use_start",
      runId,
      toolCall: {
        toolName: "Bash",
        presentation: "commandExecution",
        id,
        args: {},
        ...(id === "hidden" && { uiVisibility: "hidden" }),
      },
    },
  });
const fixture = async (relay = false) => {
  const source = new SessionLiveSource();
  const sent: LiveNotice[] = [];
  const ready = Promise.withResolvers<void>();
  let reads = 0;
  const client = new SessionLiveConnection({
    source,
    relay,
    read: async () => {
      reads++;
      return {
        turns: [],
        items: [],
        removed: [],
        scope: "ok",
        watermark: 2,
        hash,
        identity: "current",
        state: structuredClone(state),
        assertCurrent() {},
      };
    },
    send(notice) {
      sent.push(notice);
      if (sent.length === 2) ready.resolve();
      return true;
    },
  });
  source.publish(sessionId, { type: "output_checkpoint", outputCursor });
  const response = await client.request("session-v2/sessions/subscribe", {
    sessionId,
    hostId: "h",
    incarnation: "i",
    since: 2,
  });
  if ("error" in response) throw Error("rejected");
  response.delivered();
  return { client, source, sent, ready: ready.promise, reads: () => reads };
};
test.each([false, true])(
  "bounded merging relay=%s, separate reasoning, hidden calls, cumulative arguments",
  async (relay) => {
    const { source, client, ready, sent, reads } = await fixture(relay);
    const text = "中😀".repeat(8000);
    const start = performance.now();
    for (const chunk of ["思", "考"])
      source.publish(sessionId, { type: "thinking_delta", runId, text: chunk });
    for (const chunk of [text.slice(0, 2), text.slice(2)])
      source.publish(sessionId, { type: "text_delta", runId, text: chunk });
    for (const [toolCallId, value] of [
      ["call", "one"],
      ["call", "two"],
      ["hidden", "private"],
    ])
      source.publish(sessionId, {
        type: "tool_use_args_delta",
        toolCallId,
        runId,
        args: { value },
      });
    await ready;
    const ms = performance.now() - start;
    console.log(
      JSON.stringify({
        relay,
        ms,
        bytes: Buffer.byteLength(text),
        notifications: sent.length,
        reads: reads(),
      }),
    );
    expect(ms).toBeGreaterThanOrEqual((relay ? 250 : 50) - 1);
    expect(reads()).toBe(2);
    const messages = sent.filter((n) => n.method.endsWith("Message/delta"));
    let actual = "";
    for (const { params } of messages) {
      expect(params.offset).toBe(actual.length);
      const delta = String(params.delta);
      expect(Buffer.from(delta).toString("utf8")).toBe(delta);
      expect(Buffer.byteLength(delta)).toBeLessThanOrEqual(16384);
      actual += delta;
    }
    expect(actual).toBe(text);
    expect(
      sent.filter((n) => n.method.endsWith("reasoning/delta")).map((n) => n.params.delta),
    ).toEqual(["思考"]);
    expect(sent.filter((n) => n.method.endsWith("argsDelta")).at(-1)?.params).toMatchObject({
      offset: 0,
      args: { value: { value: "two" } },
    });
    expect(JSON.stringify(sent)).not.toContain("private");
    client.close();
  },
);
test("command adapter shares the merge window and reports bytes only after 256 KiB", async () => {
  const { source, client, ready, sent } = await fixture();
  const write = (itemId: string, delta: string, offset: number) =>
    source.commandOutput(sessionId, { turnId: runId, itemId, producer: "fixture", offset, delta });
  write("hidden", "private", 0);
  write("call", "a".repeat(sessionItemLimits.liveOutputBytes), 0);
  write("call", "中😀", sessionItemLimits.liveOutputBytes);
  await ready;
  const chunks = sent.filter((n) => n.method.endsWith("outputDelta")).map((n) => n.params);
  expect(chunks).toHaveLength(17);
  expect(chunks.at(-1)).toMatchObject({
    delta: "",
    suppressedBytes: sessionItemLimits.liveOutputBytes + 7,
  });
  expect(chunks.slice(0, -1).every((n) => Buffer.byteLength(String(n.delta)) === 16384)).toBe(true);
  expect(JSON.stringify(chunks)).not.toContain("private");
  client.close();
});

test("identical head digest from a replaced journal cannot authorize a speculative suffix", async () => {
  const { client, source, sent } = await fixture();
  source.publish(sessionId, {
    type: "output_checkpoint",
    outputCursor: Buffer.from(JSON.stringify({ hash, identity: "other" })).toString("base64url"),
  });
  source.publish(sessionId, { type: "text_delta", runId, text: "other-stream" });
  await Bun.sleep(80);
  expect(JSON.stringify(sent)).not.toContain("other-stream");
  client.close();
});

test("a status refresh cannot bypass the coalescing deadline of an arriving fragment", async () => {
  const { source, client, ready, sent } = await fixture();
  const start = performance.now();
  source.invalidate(sessionId);
  source.publish(sessionId, { type: "text_delta", runId, text: "中" });
  await Bun.sleep(12);
  source.publish(sessionId, { type: "text_delta", runId, text: "文" });
  await ready;
  expect(performance.now() - start).toBeGreaterThanOrEqual(sessionItemLimits.localDeltaMs - 1);
  expect(sent.filter((n) => n.method.endsWith("Message/delta")).map((n) => n.params.delta)).toEqual(
    ["中文"],
  );
  client.close();
});

test("a turn's pages go out when they change, not with every step", () => {
  const sent: Record<string, unknown>[] = [];
  const live = new LiveOutput({ since: 0, view: "summary" } as never, (_method, params) => {
    sent.push(params as Record<string, unknown>);
    return true as never;
  });
  const update = (updatedOrdinal: number, pages: number) =>
    live.apply(
      {
        turns: [
          {
            turnId: "t",
            ordinal: 1,
            updatedOrdinal,
            status: "inProgress",
            stats: { operations: updatedOrdinal, subAgents: 0, byType: {}, backgroundRunning: 0 },
            sources: Array.from({ length: pages }, (_, n) => ({
              url: `https://${n}.example.com/`,
            })),
          },
        ],
        items: [],
        removed: [],
        watermark: updatedOrdinal,
      } as never,
      undefined,
      false,
      true,
    );
  update(2, 1);
  update(3, 1);
  update(4, 2);
  const turns = sent.flatMap(({ turn }) => (turn ? [turn as { sources?: unknown[] }] : []));
  expect(turns.map((turn) => turn.sources?.length)).toEqual([1, undefined, 2]);
});
