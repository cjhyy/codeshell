import { expect, test } from "bun:test";
import type { FoldEvent } from "./events.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  foldStateLimits,
  listTurns,
  parseFoldState,
  serializeFoldState,
  type FoldState,
} from "./index.js";

// Synthetic placeholder data only. A stop can overtake the output of the
// request it interrupts; that output must land as if it had arrived first.

type Ev = Record<string, unknown> & { type: string };
const req = (messageId: string): Ev => ({ type: "stream_request_start", turnNumber: 1, messageId });
const d = (
  text: string,
  itemId?: string,
  channel = "externalRuntime",
  blockIndex?: number,
): Ev => ({
  type: "text_delta",
  text,
  ...(itemId
    ? { itemSource: { channel, itemId, ...(blockIndex !== undefined ? { blockIndex } : {}) } }
    : {}),
});
const think = (text: string): Ev => ({ type: "thinking_delta", text });
const a = (messageId: string | undefined, text: string, extra: object = {}): Ev => ({
  type: "assistant_message",
  ...(messageId !== undefined ? { messageId } : {}),
  message: { role: "assistant", content: text },
  ...extra,
});
const u = (text: string, extra: object = {}): Ev => ({
  type: "session_user_message",
  sessionId: "s",
  clientMessageId: "input-" + text,
  text,
  ...extra,
});
const stop: Ev = {
  type: "turn_complete",
  reason: "aborted_streaming",
  usage: { promptTokens: 30 },
};
const tool: Ev = { type: "tool_use_start", toolCall: { id: "t", toolName: "Read", args: {} } };
const result: Ev = { type: "tool_result", result: { id: "t", toolName: "Read", result: "value" } };
const tomb = (messageId: string): Ev => ({ type: "tombstone", messageId });
const b = [u("b"), req("mb"), d("live")].map((e) => ({ ...e, runId: "b" }));

function run(events: Ev[], reload: boolean) {
  let state: FoldState = createFoldState("s");
  const snapshot = createFoldSnapshot();
  [u("a"), req("ma"), ...events].forEach((e, i) => {
    const event = { runId: "a", ...e } as unknown as FoldEvent;
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: i + 1 }));
    if (reload) state = parseFoldState(serializeFoldState(state), "s");
  });
  return { turns: listTurns(snapshot), state };
}

const texts = (turn: ReturnType<typeof listTurns>[number], type = "agentMessage") =>
  turn.items.filter((i) => i.type === type).map((i) => (i as { text: { text: string } }).text.text);

/** Checkpoint after every frame equals one continuous fold; the stopped turn holds no open item. */
function verify(events: Ev[], expected: string[]) {
  const { turns, state } = run(events, false);
  expect(run(events, true).turns).toEqual(turns);
  const [first, second] = turns;
  expect(first!.status).toBe("interrupted");
  expect(first!.usage).toEqual({ promptTokens: 30 });
  expect(first!.finalAgentItemId).toBeUndefined();
  expect(first!.items.some((i) => i.status === "inProgress")).toBe(false);
  if (events.includes(b[0]!)) {
    expect(second!.status).toBe("inProgress");
    expect(texts(second!)).toEqual(["live"]);
  }
  expect(texts(first!)).toEqual(expected);
  return { turn: first!, state };
}

/** The same output delivered before the stop gives the same items. */
function sameAsDelivered(late: Ev[], expected: string[]) {
  const at = late.indexOf(stop);
  const delivered = [
    ...late.slice(0, at),
    ...late.slice(at + 1).filter((e) => !b.includes(e)),
    stop,
  ];
  const one = verify(late, expected).turn;
  const two = run(delivered, false).turns[0]!;
  expect(one.items.map((i) => [i.itemId, i.type, i.status])).toEqual(
    two.items.map((i) => [i.itemId, i.type, i.status]),
  );
  expect(texts(one)).toEqual(texts(two));
}

test("21.23 the rest of an interrupted segment continues it, the canonical message corrects it", () => {
  const { turn } = verify([d("draft"), stop, d(" tail"), a("ma", "final")], ["final"]);
  expect(turn.items[1]!.ordinal).toBe(3);
  sameAsDelivered([d("draft"), stop, d(" tail"), a("ma", "final")], ["final"]);
});

test("21.24 a fallback tombstone before final-only delivery", () => {
  verify([u("answer"), req("r"), tomb("r"), a("r", "final"), stop], ["final"]);
});

test("21.25 old echoes and hidden input cannot split a running reply", () => {
  verify(
    [
      u("answer"),
      d("first"),
      { ...u("hidden"), injected: true },
      u("a"),
      ...b,
      u("answer"),
      d(" tail"),
      stop,
    ],
    ["first tail"],
  );
});

test("21.126 a late tool result after resend stays on the original run", () => {
  const { turn } = verify([tool, u("answer"), ...b, result, stop], []);
  expect(turn.items.filter((i) => i.type === "toolCall").map((i) => [i.itemId, i.status])).toEqual([
    ["t", "completed"],
  ]);
});

test("a whole message delivered twice after the stop is one item", () => {
  verify([stop, ...b, a("ma", "final"), a("ma", "final")], ["final"]);
  sameAsDelivered([stop, a("ma", "final"), a("ma", "final")], ["final"]);
});

test("a native message repeated after the stop corrects the streamed segment once", () => {
  for (const cut of [0, 1, 2, 3, 4]) {
    const steps = [think("reason"), d("draft"), d(" tail"), a("ma", "canonical")];
    const events = [...steps.slice(0, cut), stop, ...b, ...steps.slice(cut), a("ma", "canonical")];
    const { turn } = verify(events, ["canonical"]);
    expect(texts(turn, "reasoning")).toEqual(["reason"]);
  }
});

test("equal text for two request ids remains two items", () => {
  verify(
    [d("same"), a("ma", "same"), req("other"), d("same"), a("other", "same"), stop],
    ["same", "same"],
  );
});

test("the suffix after a tool stays with the post-tool segment", () => {
  sameAsDelivered(
    [d("before"), tool, result, d("post"), stop, ...b, d("script")],
    ["before", "postscript"],
  );
});

test("a whole message across a tool keeps both segments and adds no combined one", () => {
  sameAsDelivered(
    [d("before"), tool, result, d("after"), stop, ...b, a("ma", "beforeafter")],
    ["before", "after"],
  );
});

test("a visible reply, a tool and a new request after the stop are boundaries", () => {
  verify([d("question"), stop, ...b, u("answer"), d("next")], ["question", "next"]);
  verify([d("before"), stop, tool, result, d("after")], ["before", "after"]);
  verify([d("one"), stop, req("other"), d("two")], ["one", "two"]);
});

test("a late message of another request never corrects the held segment", () => {
  verify([d("draft"), stop, a("other", "foreign")], ["draft", "foreign"]);
});

test("a late tombstone revokes only its own request", () => {
  sameAsDelivered([d("draft"), stop, tomb("ma")], []);
  verify([d("draft"), stop, tomb("other")], ["draft"]);
  verify([d("one"), stop, req("next"), d("two"), tomb("ma")], ["one", "two"]);
});

test("output of a new turn or a sub-agent never joins the held segment", () => {
  const { turns } = run(
    [d("held"), stop, ...b, d(" more", undefined), { ...d("child"), agentId: "x" }],
    false,
  );
  expect(texts(turns[0]!)).toEqual(["held more"]);
  expect(texts(turns[1]!)).toEqual(["live"]);
  const late = run([d("held"), stop, ...b, { ...d("next"), runId: "b" }], false).turns;
  expect(texts(late[0]!)).toEqual(["held"]);
  expect(texts(late[1]!)).toEqual(["livenext"]);
});

test("an unfinished CLI item continues; a sealed one ignores a replay from another channel", () => {
  verify([d("begin", "one"), stop, ...b, d(" end", "one")], ["begin end"]);
  // The file tracker replays the unfinished item from offset zero after takeover.
  verify([d("begin", "one"), stop, d("begin end", "one", "fileTracker")], ["begin end"]);
  const source = { channel: "externalRuntime", itemId: "one" };
  verify(
    [
      d("shown", "one"),
      { ...a("one", "shown"), itemSource: source },
      stop,
      ...b,
      d("shown", "one", "fileTracker"),
    ],
    ["shown"],
  );
  // Completed by its whole message after the stop: a later replay is not appended.
  verify(
    [
      d("sho", "one"),
      stop,
      { ...a("one", "shown"), itemSource: source },
      d("shown", "one", "fileTracker"),
    ],
    ["shown"],
  );
});

test("CLI block indices isolate blocks and a new item never mutates the previous one", () => {
  verify(
    [d("first", "one", "externalRuntime", 0), stop, ...b, d("second", "one", "externalRuntime", 1)],
    ["first", "second"],
  );
  verify(
    [d("begin", "one", "externalRuntime", 2), stop, ...b, d(" end", "one", "externalRuntime", 2)],
    ["begin end"],
  );
  verify([d("one", "item-1"), stop, ...b, d("two", "item-2")], ["one", "two"]);
  // A multi-block whole message after the stop settles each block by index.
  const blocks = [
    { type: "text", text: "first" },
    { type: "text", text: "second" },
  ];
  verify(
    [
      d("fir", "msg", "externalRuntime", 0),
      stop,
      {
        type: "assistant_message",
        messageId: "msg",
        message: { role: "assistant", content: blocks },
        itemSource: { channel: "externalRuntime", itemId: "msg" },
      },
    ],
    ["first", "second"],
  );
});

test("terminal text, a completed turn and a turn without a request are never reopened", () => {
  const ended = { ...stop, text: "final" };
  const { turns } = run([d("draft"), ended, d(" tail"), a("ma", "other")], false);
  expect(turns[0]!.finalAgentItemId).toBe("a:agentMessage:0");
  expect(texts(turns[0]!)[0]).toBe("final");
  const completed = run([d("done"), { ...stop, reason: "completed" }, d(" late")], false).turns[0]!;
  expect(completed.status).toBe("completed");
  expect(texts(completed)).toEqual(["done", " late"]);
  // Without a request identity nothing can prove that late text continues the segment.
  const state = createFoldState("s");
  const snapshot = createFoldSnapshot();
  [u("a"), d("first"), stop, d(" tail")].forEach((e, i) =>
    applyFoldOps(
      snapshot,
      foldEvent(state, { event: { runId: "a", ...e } as unknown as FoldEvent, ordinal: i + 1 }),
    ),
  );
  expect(texts(listTurns(snapshot)[0]!)).toEqual(["first", " tail"]);
});

test("late output leaves status, usage, end ordinal and final reply of the turn alone", () => {
  const before = run([d("draft"), stop], false).turns[0]!;
  const after = run([d("draft"), stop, ...b, d(" tail"), a("ma", "final"), a("ma", "final")], false)
    .turns[0]!;
  for (const key of [
    "status",
    "reason",
    "usage",
    "endOrdinal",
    "finalAgentItemId",
    "stats",
  ] as const)
    expect(after[key]).toEqual(before[key]);
});

test("held state is bounded: a fixed-size request, released with its turn", () => {
  const heldSize = (tools: number) => {
    const many: Ev[] = [];
    for (let i = 0; i < tools; i++)
      many.push(
        { type: "tool_use_start", toolCall: { id: "t" + i, toolName: "Read", args: {} } },
        d("y"),
      );
    const { state } = run([d("x"), ...many, stop], false);
    expect(JSON.stringify(state)).not.toContain('"x"');
    return JSON.stringify(state.turns.a!.scope.request).length;
  };
  // Digits of the counters may grow; no list of items or tools does.
  expect(heldSize(600) - heldSize(1)).toBeLessThan(16);
  const events: Ev[] = [];
  for (let n = 0; n < foldStateLimits.closedTurns + 4; n++)
    events.push(
      { ...u("q" + n), runId: "r" + n },
      { ...req("m" + n), runId: "r" + n },
      { ...d("x"), runId: "r" + n },
      { ...stop, runId: "r" + n },
    );
  const long = run(events, true);
  expect(long.state.turns.r0).toBeUndefined();
  expect(Object.keys(long.state.turns).length).toBeLessThanOrEqual(foldStateLimits.closedTurns + 2);
});

// The delivery orders of the desktop "delivery across the run boundary"
// matrix, folded with a checkpoint after every frame, with and without the
// external CLI's own item ids. Rendering is covered by the desktop test.
test("each delivery order resumes from any checkpoint and keeps one reply per segment", () => {
  const native: Ev[] = [
    req("second"),
    think("reason"),
    d("draft"),
    d(" tail"),
    a("second", "canonical"),
  ];
  const external: (Ev & { cli?: string })[] = [
    { ...think("reason"), cli: "example-0" },
    { ...d("checking"), cli: "example-1" },
    { type: "tool_use_start", toolCall: { id: "read", toolName: "Read", args: {} } },
    { type: "tool_result", result: { id: "read", toolName: "Read", result: "value" } },
    { ...d("after"), cli: "example-reply" },
    { ...d(" tool"), cli: "example-reply" },
  ];
  let count = 0;
  for (const [producer, steps, answers] of [
    ["native", native, 0],
    ["external", external, 1],
    ["external", external, 2],
  ] as const)
    for (let cut = 0; cut <= steps.length; cut++)
      for (const stopped of ["accepted", "terminal-first", "rejected"] as const)
        for (const resend of stopped === "rejected" ? [false] : [false, true]) {
          count++;
          for (const cli of producer === "native" ? [false] : [false, true]) {
            const frames: Ev[] = [];
            const emit = ({ cli: id, ...e }: Ev & { cli?: string }, name = "a") =>
              frames.push({
                runId: "run-" + name,
                clientMessageId: "input-" + name,
                ...e,
                ...(cli && id && name === "a"
                  ? { itemSource: { channel: "externalRuntime", itemId: id } }
                  : {}),
              });
            const begin = (name: string) => {
              emit({ type: "session_user_message", sessionId: "s", text: name }, name);
              emit({ type: "session_started", sessionId: "s", promptTokens: 0 }, name);
              emit({ ...req("assistant-" + name), turnNumber: 1 }, name);
            };
            begin("a");
            emit(d("first"));
            for (let n = 1; n <= answers; n++) {
              if (n > 1) emit(d("another question"));
              const reply = { ...u("answer " + n), clientMessageId: "answer-" + n };
              emit(reply);
              emit(reply);
              emit({ ...reply, clientMessageId: "hidden-" + n, text: "private", injected: true });
            }
            const finish = () =>
              emit({ ...stop, reason: stopped === "rejected" ? "completed" : "aborted_streaming" });
            for (const step of steps.slice(0, cut)) emit(step);
            if (stopped === "terminal-first") finish();
            if (resend) {
              begin("b");
              emit(d("still-live"), "b");
            }
            for (const step of steps.slice(cut)) emit(step);
            if (producer === "native") emit(native.at(-1)!);
            if (stopped !== "terminal-first") finish();
            const fold = (reload: boolean) => {
              let state = createFoldState("s");
              const snapshot = createFoldSnapshot();
              frames.forEach((event, i) => {
                applyFoldOps(
                  snapshot,
                  foldEvent(state, { event: event as unknown as FoldEvent, ordinal: i + 1 }),
                );
                if (reload) state = parseFoldState(serializeFoldState(state), "s");
              });
              return listTurns(snapshot);
            };
            const turns = fold(false);
            expect(fold(true)).toEqual(turns);
            const original = turns[0]!;
            expect(original.status).toBe(stopped === "rejected" ? "completed" : "interrupted");
            expect(original.usage).toEqual({ promptTokens: 30 });
            expect(texts(original)).toEqual([
              "first",
              ...(answers === 2 ? ["another question"] : []),
              ...(producer === "native" ? ["canonical"] : ["checking", "after tool"]),
            ]);
            expect(texts(original, "reasoning")).toEqual(["reason"]);
            expect(original.items.some((i) => i.status === "inProgress")).toBe(false);
            if (resend) expect(turns[1]!.status).toBe("inProgress");
          }
        }
  expect(count).toBe(100);
});
