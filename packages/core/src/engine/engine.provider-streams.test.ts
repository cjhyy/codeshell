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
import { STREAM_WATCHDOG_CONFIG } from "../llm/stream-watchdog.js";
import type { ClientDefaults, LLMConfig, StreamEvent } from "../types.js";
import { Engine } from "./engine.js";
import type { EngineRunOptions } from "./run-types.js";

/**
 * Replies that do not arrive whole, and requests refused as too long: a real
 * Engine on the real provider clients, with only the HTTP transport replaced.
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

/** A reply that arrives a piece at a time, as each protocol spells it. */
interface Wire {
  llm: Partial<LLMConfig>;
  begin: string;
  piece: (text: string) => string;
  end: (text: string) => string;
}
const chat = (delta: Json, finish_reason: string | null, usage?: Json) =>
  `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`;
const wires: Record<"messages" | "chat" | "responses", Wire> = {
  messages: {
    llm: { provider: "anthropic", model: "claude-sonnet-4-6" },
    begin:
      frame("message_start", { message: { ...claude.message({ text: "" }), content: [] } }) +
      frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    piece: (text) =>
      frame("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
    end: () =>
      frame("content_block_stop", { index: 0 }) +
      frame("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } }) +
      frame("message_stop"),
  },
  chat: {
    llm: { provider: "openai", model: "deepseek-chat" },
    begin: chat({ role: "assistant", content: "" }, null),
    piece: (content) => chat({ content }, null),
    end: () =>
      chat({}, "stop", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }) +
      "data: [DONE]\n\n",
  },
  responses: {
    llm: { provider: "openai", model: "gpt-6", openaiApi: "responses" },
    begin: frame("response.created", { response: { id: "r", status: "in_progress", output: [] } }),
    piece: (delta) =>
      frame("response.output_text.delta", {
        item_id: "i",
        output_index: 0,
        content_index: 0,
        delta,
      }),
    end: (text) =>
      frame("response.completed", {
        response: {
          id: "r",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
          ],
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        },
      }),
  },
};
async function* said(wire: Wire, text: string): Body {
  yield wire.begin + wire.piece(text) + wire.end(text);
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `pieces` pieces a tenth of a second apart; without a number it never ends. */
async function* spokenSlowly(wire: Wire, pieces = Infinity): Body {
  yield wire.begin;
  let text = "";
  for (let index = 1; index <= pieces; index++) {
    text += `${index} `;
    yield wire.piece(`${index} `);
    await pause(100);
  }
  yield wire.end(text);
}

const overloaded = () =>
  frame("error", { error: { type: "overloaded_error", message: "Overloaded" } });
const dropped = (): string => {
  throw new TypeError("terminated");
};

type Answer = Body | Json | Response;

function respond(answer: Answer, signal: AbortSignal | null | undefined): Response {
  if (answer instanceof Response) return answer;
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
  onMain: (request: Json, call: number) => Answer,
  options: EngineRunOptions = {},
  defaults: ClientDefaults = {},
  llm: Partial<LLMConfig> = wires.messages.llm,
  before: string[] = [],
) {
  const root = mkdtempSync(join(tmpdir(), "engine-provider-streams-"));
  roots.push(root);
  let calls = 0;
  const engine = new Engine({
    llm: { ...llm, apiKey: "test", baseUrl: "https://provider.invalid" },
    clientDefaults: {
      ...defaults,
      fetch: (async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as Json;
        if (!JSON.stringify(request).includes("Working directory:"))
          return Response.json({ error: { message: "main requests only" } }, { status: 400 });
        return respond(onMain(request, ++calls), init?.signal);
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
  for (const question of before) await engine.run(question, { sessionId: "s1", onStream() {} });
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

describe("a reply that takes its time", () => {
  const tooLong =
    "The reply ran past its time limit.\n" +
    "→ Ask it to continue from where it stopped, or ask for a shorter reply.";
  const watchdog = { ...STREAM_WATCHDOG_CONFIG };
  afterEach(() => {
    Object.assign(STREAM_WATCHDOG_CONFIG, watchdog);
  });

  for (const [protocol, wire] of Object.entries(wires)) {
    it(`is not cut while it keeps arriving (${protocol})`, async () => {
      const { result, events, calls } = await run(
        () => spokenSlowly(wire, 45),
        { modelBudget: { attemptTimeoutMs: 3_000, stepTimeoutMs: 3_500 } },
        {},
        wire.llm,
      );

      expect(errors(events)).toEqual([]);
      expect(result.reason).toBe("completed");
      expect(calls).toBe(1);
      expect(result.text).toEndWith(" 44 45 ");
    });

    it(`is cut at the time limit when nothing watches for silence (${protocol})`, async () => {
      STREAM_WATCHDOG_CONFIG.enabled = false;
      const { result, events, calls } = await run(
        () => spokenSlowly(wire),
        { modelBudget: { attemptTimeoutMs: 3_000 } },
        {},
        wire.llm,
      );

      expect(result.reason).toBe("model_error");
      expect(errors(events)).toEqual([tooLong]);
      expect(calls).toBe(1);
      expect(result.text).toStartWith("1 2 3 ");
      expect(screen(events)).toEqual([`reply: ${result.text}`, "error"]);
    });
  }

  it("is cut when the time of the whole run is up", async () => {
    const { result, events, calls } = await run(() => spokenSlowly(wires.messages), {
      modelBudget: { deadlineAt: Date.now() + 6_000 },
    });

    expect(result.reason).toBe("model_error");
    expect(errors(events)).toEqual([tooLong]);
    expect(calls).toBe(1);
    expect(screen(events)).toEqual([`reply: ${result.text}`, "error"]);
  });

  it("is asked for again once it has gone silent", async () => {
    STREAM_WATCHDOG_CONFIG.idleTimeoutMs = 2_000;
    const { result, events, calls } = await run((request, call) =>
      call === 1
        ? (async function* () {
            yield wires.messages.begin + wires.messages.piece("HALF of the answer");
            await new Promise(() => {});
          })()
        : claude.answer(request, { text: "The whole answer" }),
    );

    expect(result.reason).toBe("completed");
    expect(calls).toBe(2);
    expect(screen(events)).toEqual(["reply: The whole answer"]);
  }, 60_000);

  it("is not silent while the provider says it is still at work", async () => {
    STREAM_WATCHDOG_CONFIG.idleTimeoutMs = 2_000;
    const { result, calls } = await run(async function* () {
      yield wires.messages.begin;
      for (let index = 0; index < 15; index++) {
        await pause(200);
        yield frame("ping");
      }
      yield wires.messages.piece("The whole answer") + wires.messages.end("");
    });

    expect(result.reason).toBe("completed");
    expect(calls).toBe(1);
    expect(result.text).toBe("The whole answer");
  });
});

describe("a request the provider refuses as too long", () => {
  const words = "Your input exceeds the context window of this model.";
  const code = "context_length_exceeded";
  const refuse = (error: Json, status = 400) => Response.json({ type: "error", error }, { status });
  const refusals: Record<string, [Wire, () => Answer]> = {
    "Chat Completions, by its code": [
      wires.chat,
      () => refuse({ code, message: "Please reduce the length of the messages." }),
    ],
    "Chat Completions, by the code of the provider behind a router": [
      wires.chat,
      () => refuse({ code: 400, message: "Provider error", metadata: { error_type: code } }),
    ],
    "Responses, before the stream": [wires.responses, () => refuse({ code, message: words })],
    "Responses, as an error event": [
      wires.responses,
      async function* () {
        yield wires.responses.begin + frame("error", { code, message: words, param: "input" });
      },
    ],
    "Responses, as an error object in the stream": [
      wires.responses,
      async function* () {
        yield wires.responses.begin + frame("error", { error: { code, message: words } });
      },
    ],
    "Responses, as a failed response": [
      wires.responses,
      async function* () {
        const response = { id: "r", status: "failed", output: [], error: { code, message: words } };
        yield wires.responses.begin + frame("response.failed", { response });
      },
    ],
    "Messages, by its words": [
      wires.messages,
      () =>
        refuse({
          type: "invalid_request_error",
          message:
            "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, " +
            "decrease input length or `max_tokens` and try again",
        }),
    ],
    "Messages, by its size": [
      wires.messages,
      () => refuse({ type: "request_too_large", message: "Request exceeds the size limit" }, 413),
    ],
  };

  for (const [how, [wire, refusal]] of Object.entries(refusals)) {
    it(`is made shorter and sent again (${how})`, async () => {
      const old = "An answer from long ago. ".repeat(40);
      const { result, events } = await run(
        (request, call) => {
          if (call <= 2) return said(wire, call === 1 ? old : "Noted.");
          return JSON.stringify(request).includes(old) ? refusal() : said(wire, "The answer");
        },
        {},
        {},
        wire.llm,
        ["Tell me a story", "Remember it"],
      );

      expect(errors(events)).toEqual([]);
      expect(result.reason).toBe("completed");
      expect(result.text).toBe("The answer");
    });
  }
});

it("keeps a reply that ran into the end of the context window", async () => {
  const { result, events, calls } = await run((_request, call) =>
    call === 1
      ? (async function* () {
          const { begin, piece, end } = wires.messages;
          yield begin + piece("HALF of the answer");
          yield end("").replace("end_turn", "model_context_window_exceeded");
        })()
      : Response.json(
          {
            type: "error",
            error: { type: "invalid_request_error", message: "prompt is too long" },
          },
          { status: 400 },
        ),
  );

  expect(calls).toBe(2);
  expect(result.text).toBe("HALF of the answer");
  expect(screen(events)).toEqual(["reply: HALF of the answer", "error"]);
  expect(errors(events)).toEqual([expect.stringContaining("exceeded the model's context window")]);
});
