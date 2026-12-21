import { describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import { fixture, type Frame } from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";

// The 100 delivery orders of `streamRunOwnership.test.ts` "delivery across the
// run boundary", in their original order and names. Each journal is redacted,
// folded, served through the shared client and rendered with the process
// expanded. Checkpoint resumption of the same journals is checked by the
// fold itself (core item-fold late-delivery test). Every case is checked twice: as recorded, and with the external
// CLI's own item ids on its text, which must give the same screen.

type Step = Frame & { cli?: string };
const native: Step[] = [
  { type: "stream_request_start", turnNumber: 2, messageId: "second" },
  { type: "thinking_delta", text: "reason" },
  { type: "text_delta", text: "draft" },
  { type: "text_delta", text: " tail" },
  {
    type: "assistant_message",
    messageId: "second",
    message: { role: "assistant", content: "canonical" },
  },
];
const external: Step[] = [
  { type: "thinking_delta", text: "reason", cli: "example-0" },
  { type: "text_delta", text: "checking", cli: "example-1" },
  { type: "tool_use_start", toolCall: { id: "read", toolName: "Read", args: {} } },
  { type: "tool_result", result: { id: "read", toolName: "Read", result: "value" } },
  { type: "text_delta", text: "after", cli: "example-reply" },
  { type: "text_delta", text: " tool", cli: "example-reply" },
];
const terminal: Frame = { type: "turn_complete", reason: "aborted_streaming" };
const cases = [
  { producer: "native", steps: native, answers: 0 },
  { producer: "external", steps: external, answers: 1 },
  { producer: "external", steps: external, answers: 2 },
].flatMap((trace) =>
  Array.from({ length: trace.steps.length + 1 }, (_, cut) =>
    (["accepted", "terminal-first", "rejected"] as const).flatMap((stop) =>
      (stop === "rejected" ? [false] : [false, true]).map((resend) => ({
        ...trace,
        cut,
        stop,
        resend,
      })),
    ),
  ).flat(),
);
type Case = (typeof cases)[number];

function journal({ producer, steps, answers, cut, stop, resend }: Case, cli: boolean): Frame[] {
  const frames: Frame[] = [];
  const emit = (e: Step, name = "a") => {
    const { cli: itemId, ...frame } = e;
    frames.push({
      runId: "run-" + name,
      clientMessageId: "input-" + name,
      ...frame,
      ...(cli && itemId && name === "a"
        ? { itemSource: { channel: "externalRuntime", itemId } }
        : {}),
    });
  };
  const start = (name: string) => {
    emit({ type: "session_user_message", sessionId: "s", text: name }, name);
    emit({ type: "session_started", sessionId: "s", promptTokens: 0 }, name);
    emit({ type: "stream_request_start", turnNumber: 1, messageId: "assistant-" + name }, name);
  };
  start("a");
  emit({ type: "text_delta", text: "first" });
  for (let n = 1; n <= answers; n++) {
    if (n > 1) emit({ type: "text_delta", text: "another question" });
    const reply: Frame = {
      type: "session_user_message",
      sessionId: "s",
      clientMessageId: "answer-" + n,
      text: "answer " + n,
    };
    emit(reply);
    emit(reply);
    emit({ ...reply, clientMessageId: "hidden-" + n, text: "private", injected: true });
  }
  // The terminal carries this run's usage; no local stop marker exists.
  const finish = () =>
    emit({
      ...terminal,
      reason: stop === "rejected" ? "completed" : terminal.reason,
      usage: { promptTokens: 30 },
    });
  for (const step of steps.slice(0, cut)) emit(step);
  if (stop === "terminal-first") finish();
  if (resend) {
    start("b");
    emit({ type: "text_delta", text: "still-live" }, "b");
  }
  for (const step of steps.slice(cut)) emit(step);
  if (producer === "native") emit(native.at(-1)!);
  if (stop !== "terminal-first") finish();
  return frames;
}

const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
const tree = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(tree)];
const textOf = (n: any): string =>
  n.childNodes?.length
    ? Array.from(n.childNodes).map(textOf).join("")
    : (n.nodeValue ?? n.textContent ?? "");

async function screen(frames: Frame[]) {
  const f = await fixture(frames);
  const el = document.createElement("div"),
    root = createRoot(el);
  try {
    await act(async () => {
      root.render(<SessionMessages client={f.client} />);
      await f.client.open("s");
    });
    const heading = tree(el).find((n) => props(n)["data-process"] === "run-a");
    if (heading && !props(heading)["aria-expanded"])
      await act(async () => {
        props(heading).onClick({ currentTarget: heading, stopPropagation() {} });
      });
    const dom = tree(el).filter((n) => props(n)["data-turn-id"] !== undefined);
    const [original, next] = dom;
    const view = f.client.current!.state;
    const turn = view.turns.find((t) => t.turnId === "run-a")!;
    const items = view.visibleItems.filter((t) => t.turnId === "run-a");
    const texts = (type: string) =>
      items
        .filter((t) => t.type === type)
        .map((t) => (t as { text?: { text: string } }).text?.text);
    const shown = (type: string) =>
      original
        ? tree(original)
            .filter((n) => props(n)["data-item-type"] === type)
            .map(textOf)
        : [];
    return {
      turns: dom.map((n) => [props(n)["data-turn-id"], props(n)["data-turn-status"]]),
      input: texts("userMessage"),
      agent: texts("agentMessage"),
      thought: texts("reasoning"),
      open: items.filter((t) => t.status === "inProgress").map((t) => t.type),
      usage: turn.usage?.promptTokens,
      final: turn.finalAgentItemId,
      tools: items.filter((t) => t.type === "toolCall").map((t) => t.status),
      visible: shown("userMessage"),
      shownAgents: shown("agentMessage").length,
      shownAgentText: shown("agentMessage").join("\n"),
      hidden: textOf(el).includes("private"),
      leaks: original ? textOf(original).includes("still-live") : true,
      next: next ? textOf(next).includes("still-live") : false,
    };
  } finally {
    act(() => root.unmount());
    f.client.dispose();
  }
}

describe("delivery across the run boundary", () => {
  for (const c of cases) {
    const { producer, answers, cut, stop, resend } = c;
    test(`${producer} answers=${answers} cut=${cut} ${stop} resend=${resend}`, async () => {
      ensureMiniDom();
      const input = ["a", ...Array.from({ length: answers }, (_, k) => "answer " + (k + 1))];
      const agent = [
        "first",
        ...(answers === 2 ? ["another question"] : []),
        ...(producer === "native" ? ["canonical"] : ["checking", "after tool"]),
      ];
      const expected = {
        turns: [
          ["run-a", stop === "rejected" ? "completed" : "interrupted"],
          ...(resend ? [["run-b", "inProgress"]] : []),
        ],
        input,
        agent,
        thought: ["reason"],
        open: [],
        usage: 30,
        final: undefined,
        tools: answers ? ["completed"] : [],
        visible: input,
        shownAgents: agent.length,
        hidden: false,
        leaks: false,
        next: resend,
      };
      const variants = producer === "native" ? [false] : [false, true];
      for (const cli of variants) {
        const frames = journal(c, cli);
        expect(frames.filter((f) => f.itemSource).length).toBe(cli ? 4 : 0);
        const { shownAgentText, ...actual } = await screen(frames);
        expect(actual).toEqual(expected);
        for (const text of agent) expect(shownAgentText).toContain(text.trim());
      }
    });
  }
  test("covers the original matrix", () => expect(cases).toHaveLength(100));
});
