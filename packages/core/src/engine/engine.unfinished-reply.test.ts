import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMError } from "../exceptions.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "../session/item-fold/index.js";
import type { LLMResponse, Message, StreamEvent, ToolCall } from "../types.js";
import { Engine } from "./engine.js";

/**
 * What becomes of reply text the user has already read when the model does not
 * get to finish it: driven through a real Engine, with only the model client
 * replaced.
 */
const provider = "fake-unfinished-reply";

interface Scenario {
  onMain: (options: CreateMessageOptions, call: number) => LLMResponse | Promise<LLMResponse>;
  requests: Message[][];
}
const scenarios = new Map<string, Scenario>();

class UnfinishedReplyClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const scenario = scenarios.get(this.model)!;
    if (!options.systemPrompt.includes("Working directory:"))
      return { text: "auxiliary reply", toolCalls: [], stopReason: "end_turn" };
    scenario.requests.push(structuredClone(options.messages));
    return scenario.onMain(options, scenario.requests.length);
  }
}
registerProvider(provider, UnfinishedReplyClient);

/** Delivers `text` the way a provider stream does, then resolves with it. */
function say(
  options: CreateMessageOptions,
  text: string,
  stopReason = "end_turn",
  toolCalls: ToolCall[] = [],
): LLMResponse {
  if (options.stream)
    for (const piece of text.match(/.{1,5}/gs) ?? [])
      options.onChunk?.({ type: "text", text: piece });
  return { text, toolCalls, stopReason };
}

const lostConnection = () => new Error("socket closed");
const missingTool = (id: string): ToolCall => ({ id, toolName: "MissingTool", args: {} });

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
        : item.type === "notice"
          ? [`${item.level}`]
          : [],
    ),
  );
}

describe("a reply the model did not finish", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    scenarios.clear();
  });

  function setup(onMain: Scenario["onMain"], maxTurns = 20) {
    const root = mkdtempSync(join(tmpdir(), "engine-unfinished-reply-"));
    roots.push(root);
    const model = `${provider}-${crypto.randomUUID()}`;
    const scenario: Scenario = { onMain, requests: [] };
    scenarios.set(model, scenario);
    const makeEngine = (): Engine => {
      const engine = new Engine({
        llm: { provider, model, apiKey: "test" } as never,
        cwd: root,
        sessionStorageDir: join(root, "sessions"),
        enabledBuiltinTools: [],
        settingsScope: "isolated",
        maxTurns,
        headless: true,
        permissionMode: "bypassPermissions",
      } as never);
      (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
      return engine;
    };
    const engine = makeEngine();
    const run = async (task: string, using = engine, signal?: AbortSignal) => {
      const events: StreamEvent[] = [];
      const first = scenario.requests.length;
      const result = await using.run(task, {
        sessionId: "s1",
        signal,
        onStream: (event) => events.push(event),
      });
      return { result, events, requests: scenario.requests.slice(first) };
    };
    /** Assistant text in the order it was written to disk. */
    const recorded = (): string[] =>
      readFileSync(join(root, "sessions", "s1", "transcript.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "message" && event.data.role === "assistant")
        .map(({ data: { content } }) =>
          typeof content === "string"
            ? content
            : content.map((block: { text?: string }) => block.text ?? "").join(""),
        );
    return { makeEngine, run, recorded };
  }

  const errors = (events: StreamEvent[]) => events.filter((event) => event.type === "error");
  const saw = (request: Message[] | undefined, text: string): boolean =>
    (request ?? []).some(
      (message) => message.role === "assistant" && JSON.stringify(message.content).includes(text),
    );
  /** The model is told that the text it finds in history is not a whole reply. */
  const toldUnfinished = (request: Message[] | undefined): boolean =>
    (request ?? []).some(
      (message) =>
        message.role === "user" &&
        JSON.stringify(message.content).includes("ended before it was finished"),
    );

  const continuations: Record<string, { onMain: Scenario["onMain"]; reply: string }> = {
    "its continuation fails": {
      onMain: (options, call) => {
        if (call === 1) return say(options, "PART-1 of the report. ", "length");
        if (call > 2) return say(options, "ok");
        say(options, "PART-2 of the report. ");
        throw lostConnection();
      },
      reply: "PART-1 of the report. PART-2 of the report. ",
    },
    "three continuations are not enough": {
      onMain: (options, call) =>
        call <= 4 ? say(options, `PART-${call} `, "length") : say(options, "ok"),
      reply: "PART-1 PART-2 PART-3 PART-4 ",
    },
  };
  for (const [why, { onMain, reply }] of Object.entries(continuations)) {
    it(`stays on screen and in history when ${why}`, async () => {
      const { makeEngine, run, recorded } = setup(onMain);

      const { result, events } = await run("write the report");
      expect(result.reason).toBe("model_error");
      expect(result.text).toBe(reply);
      expect(errors(events)).toHaveLength(1);
      expect(events.some((event) => event.type === "tombstone")).toBe(false);
      expect(screen(events)).toEqual([`reply: ${reply}`, "error"]);
      expect(recorded()).toEqual([reply]);

      for (const next of [await run("go on"), await run("go on", makeEngine())]) {
        expect(saw(next.requests[0], reply)).toBe(true);
        expect(toldUnfinished(next.requests[0])).toBe(true);
      }
    });
  }

  it("stays when the first request breaks off and is not sent again", async () => {
    const { run, recorded } = setup((options, call) => {
      if (call > 1) return say(options, "ok");
      say(options, "HALF of the answer");
      throw new LLMError("key revoked", provider, { status: 401 });
    });

    const { result, events } = await run("Q1");
    expect(result.reason).toBe("model_error");
    expect(screen(events)).toEqual(["reply: HALF of the answer", "error"]);
    expect(recorded()).toEqual(["HALF of the answer"]);
    expect(saw((await run("go on")).requests[0], "HALF of the answer")).toBe(true);
  });

  it("stays when sending the request again fails as well", async () => {
    const { run, recorded } = setup((options, call) => {
      if (call > 2) return say(options, "ok");
      say(options, "HALF of the answer");
      throw lostConnection();
    });

    const { result, events, requests } = await run("Q1");
    expect(requests).toHaveLength(2);
    expect(result.reason).toBe("model_error");
    expect(screen(events)).toEqual(["reply: HALF of the answer", "error"]);
    expect(recorded()).toEqual(["HALF of the answer"]);
    expect(saw((await run("go on")).requests[0], "HALF of the answer")).toBe(true);
  });

  it("does not repeat the previous step when only blank text had arrived", async () => {
    const { run, recorded } = setup((options, call) => {
      if (call === 1) return say(options, "Looking at the files.", "tool_use", [missingTool("t1")]);
      say(options, "\n\n");
      throw new LLMError("key revoked", provider, { status: 401 });
    });

    const { result, events } = await run("Q1");
    expect(result.reason).toBe("model_error");
    expect(screen(events).filter((line) => line.includes("Looking"))).toHaveLength(1);
    expect(recorded()).toEqual(["Looking at the files."]);
  });

  it("makes way for the complete reply once that has arrived", async () => {
    const { run, recorded } = setup((options, call) => {
      if (call > 1) return say(options, "The whole answer");
      say(options, "HALF of the answer");
      throw lostConnection();
    });

    const { result, events } = await run("Q1");
    expect(result.reason).toBe("completed");
    expect(screen(events)).toEqual(["reply: The whole answer"]);
    expect(recorded()).toEqual(["The whole answer"]);
  });

  const stops: Record<string, { onMain: Scenario["onMain"]; before: string[]; reply: string }> = {
    "in a later step": {
      onMain: (options, call) =>
        call === 1
          ? say(options, "Looking at the files.", "tool_use", [missingTool("t1")])
          : say(options, "HALF of the answer"),
      before: ["Looking at the files."],
      reply: "HALF of the answer",
    },
    "in a continuation": {
      onMain: (options, call) =>
        call === 1 ? say(options, "PART-1 ", "length") : say(options, "PART-2 "),
      before: [],
      reply: "PART-1 PART-2 ",
    },
  };
  for (const [when, { onMain, before, reply }] of Object.entries(stops)) {
    it(`stays when Stop lands ${when}`, async () => {
      const stop = new AbortController();
      const { run, recorded } = setup((options, call) => {
        const response = onMain(options, call);
        if (call !== 2) return response;
        return new Promise((_resolve, reject) => {
          options.signal!.addEventListener("abort", () =>
            reject(new DOMException("Request cancelled", "AbortError")),
          );
          setTimeout(() => stop.abort(), 0);
        });
      });

      const { result, events } = await run("Q1", undefined, stop.signal);
      expect(result.reason).toBe("aborted_streaming");
      expect(errors(events)).toHaveLength(0);
      expect(screen(events)).toEqual([...before, reply].map((text) => `reply: ${text}`));
      expect(recorded()).toEqual([...before, reply]);

      const next = await run("go on");
      expect(saw(next.requests[0], reply)).toBe(true);
      expect(toldUnfinished(next.requests[0])).toBe(true);
    });
  }

  it("keeps what was said before a tool call that was cut off", async () => {
    const { makeEngine, run, recorded } = setup((options, call) =>
      call === 1
        ? say(options, "Writing the file now.", "length", [missingTool("t1")])
        : say(options, "Done."),
    );

    const { result } = await run("Q1");
    expect(result.reason).toBe("completed");
    expect(recorded()).toEqual(["Writing the file now.", "Done."]);
    expect(saw((await run("go on", makeEngine())).requests[0], "Writing the file now.")).toBe(true);
  });

  const closings: Record<string, (options: CreateMessageOptions) => LLMResponse> = {
    "is cut off": (options) => say(options, "The report so f", "length"),
    "breaks off": (options) => {
      say(options, "The report so f");
      throw lostConnection();
    },
  };
  for (const [how, closing] of Object.entries(closings)) {
    it(`keeps the closing report of a run at its turn limit when that ${how}`, async () => {
      const { run, recorded } = setup((options, call) => {
        if (call === 1) return say(options, "Step one.", "tool_use", [missingTool("t1")]);
        return call === 2 ? closing(options) : say(options, "ok");
      }, 1);

      const { result, events } = await run("Q1");
      expect(result.reason).toBe("max_turns");
      expect(screen(events)).toEqual(["reply: Step one.", "reply: The report so f"]);
      expect(recorded()).toEqual(["Step one.", "The report so f"]);
      expect(saw((await run("go on")).requests[0], "The report so f")).toBe(true);
    });
  }
});
