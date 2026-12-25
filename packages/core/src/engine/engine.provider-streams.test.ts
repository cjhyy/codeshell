import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "../session/item-fold/index.js";
import type { ClientDefaults, StreamEvent } from "../types.js";
import { Engine } from "./engine.js";
import type { EngineRunOptions } from "./run-types.js";

/**
 * Replies that do not arrive whole: a real Engine on the real provider
 * clients, with only the HTTP transport replaced.
 */
type Body = AsyncGenerator<string>;
type Json = Record<string, unknown>;

const frame = (type: string, data: Json = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

interface Reply {
  text: string;
  tool?: { id: string; name: string; input: Json };
  inputTokens?: number;
}

/** A Messages reply: whole, or as a stream that may break off before its end. */
const claude = {
  message: ({ text, tool, inputTokens = 100 }: Reply): Json => ({
    id: "m",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text }, ...(tool ? [{ type: "tool_use", ...tool }] : [])],
    stop_reason: tool ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: 20 },
  }),
  async *stream(reply: Reply, breakOff?: () => string): Body {
    const { content, stop_reason, ...message } = claude.message(reply);
    yield frame("message_start", { message: { ...message, content: [], stop_reason: null } });
    for (const [index, block] of (content as Json[]).entries()) {
      const text = block.type === "text";
      const empty = text ? { text: "" } : { input: {} };
      yield frame("content_block_start", { index, content_block: { ...block, ...empty } });
      const delta = text
        ? { type: "text_delta", text: block.text }
        : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };
      yield frame("content_block_delta", { index, delta });
      yield frame("content_block_stop", { index });
    }
    if (breakOff) yield breakOff();
    yield frame("message_delta", {
      delta: { stop_reason, stop_sequence: null },
      usage: { output_tokens: 20 },
    });
    yield frame("message_stop");
  },
  answer: (request: Json, reply: Reply): Body | Json =>
    request.stream ? claude.stream(reply) : claude.message(reply),
};

const overloaded = () =>
  frame("error", { error: { type: "overloaded_error", message: "Overloaded" } });
const dropped = (): string => {
  throw new TypeError("terminated");
};

function respond(answer: Body | Json, signal: AbortSignal | null | undefined): Response {
  if (!(Symbol.asyncIterator in answer)) return Response.json(answer);
  const encoder = new TextEncoder();
  const body = answer as Body;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
      async pull(controller) {
        const next = await body.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** The conversation as the clients that render Session items show it. */
function screen(events: StreamEvent[]): string[] {
  const state = createFoldState("s1");
  const snapshot = createFoldSnapshot();
  const { runId } = events.find((event) => "runId" in event) as { runId?: string };
  events.forEach((event, index) =>
    applyFoldOps(
      snapshot,
      foldEvent(state, { event: { runId, ...event } as never, ordinal: index + 1 }),
    ),
  );
  return listTurns(snapshot).flatMap((turn) =>
    turn.items.flatMap((item) =>
      item.type === "agentMessage"
        ? [`reply: ${item.text.text}`]
        : item.type === "toolCall"
          ? [`${item.toolName} ${item.toolCallId}`]
          : item.type === "notice"
            ? [item.level]
            : [],
    ),
  );
}

/** What was on screen when the last reply had arrived, before the run settled it. */
const live = (events: StreamEvent[]): string[] =>
  screen(events.slice(0, events.findLastIndex((event) => event.type === "text_delta") + 1));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function run(
  onMain: (request: Json, call: number) => Body | Json,
  options: EngineRunOptions = {},
  defaults: ClientDefaults = {},
) {
  const root = mkdtempSync(join(tmpdir(), "engine-provider-streams-"));
  roots.push(root);
  let calls = 0;
  const engine = new Engine({
    llm: {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      apiKey: "test",
      baseUrl: "https://provider.invalid",
    },
    clientDefaults: {
      ...defaults,
      fetch: (async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as Json;
        const main = JSON.stringify(request).includes("Working directory:");
        return respond(
          main ? onMain(request, ++calls) : claude.answer(request, { text: "auxiliary reply" }),
          init?.signal,
        );
      }) as typeof fetch,
    },
    cwd: root,
    sessionStorageDir: join(root, "sessions"),
    enabledBuiltinTools: ["Read"],
    settingsScope: "isolated",
    maxTurns: 5,
    headless: true,
    permissionMode: "bypassPermissions",
  } as never);
  (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
  const events: StreamEvent[] = [];
  const result = await engine.run("Q1", {
    sessionId: "s1",
    onStream: (event) => events.push(event),
    ...options,
  });
  return { result, events, calls };
}

const errors = (events: StreamEvent[]): string[] =>
  events.flatMap((event) => (event.type === "error" ? [event.error] : []));

describe("a reply whose stream breaks off", () => {
  for (const [how, breakOff] of Object.entries({
    "the provider reports an error": overloaded,
    "the connection drops": dropped,
  })) {
    it(`is on screen once when ${how}`, async () => {
      const { result, events, calls } = await run((request, call) =>
        call === 1
          ? claude.stream({ text: "HALF of the answer" }, breakOff)
          : claude.answer(request, { text: "The whole answer" }),
      );

      expect(result.reason).toBe("completed");
      expect(calls).toBe(2);
      expect(live(events)).toEqual(["reply: The whole answer"]);
      expect(screen(events)).toEqual(["reply: The whole answer"]);
    });
  }

  it("leaves no tool call behind that never ran", async () => {
    const { result, events } = await run((request, call) => {
      if (call > 2) return claude.answer(request, { text: "Done." });
      const tool = { id: `toolu_${call}`, name: "Read", input: { file_path: "/nowhere" } };
      const reply = { text: "Reading.", tool };
      return call === 1 ? claude.stream(reply, overloaded) : claude.answer(request, reply);
    });

    expect(result.reason).toBe("completed");
    expect(screen(events)).toEqual(["reply: Reading.", "Read toolu_2", "reply: Done."]);
  });

  it("counts against the token budget of a Goal", async () => {
    const { result, calls } = await run(
      (request, call) =>
        call === 1
          ? claude.stream({ text: "HALF of the answer", inputTokens: 5_000 }, overloaded)
          : claude.answer(request, { text: "The whole answer" }),
      { goal: { objective: "answer", tokenBudget: 4_000 } },
    );

    expect(calls).toBe(2);
    expect(result.reason).toBe("goal_budget_exhausted");
  });
});

it("says that a request ran out of time, not that somebody stopped it", async () => {
  const { result, events } = await run(
    async function* () {
      yield await new Promise<string>(() => {});
    },
    { modelBudget: { attemptTimeoutMs: 500 } },
    { retryMaxAttempts: 2 },
  );

  expect(result.reason).toBe("model_error");
  expect(errors(events)).toEqual([expect.stringContaining("The request timed out")]);
});
