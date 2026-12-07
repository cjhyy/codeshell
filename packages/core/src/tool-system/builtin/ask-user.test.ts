import { describe, it, expect } from "bun:test";
import {
  askUserTool,
  askUserToolRecorded,
  askUserToolDef,
  askUserAsyncTool,
  askUserAsyncToolRecorded,
  askUserAsyncToolDef,
  ASK_USER_AUTO_RESOLVE_MS,
} from "./ask-user.js";
import type { ToolContext, AskUserOptions } from "../context.js";

/** Capture the args askUser was called with, return a canned answer. */
function ctxWith(
  answer: string | Promise<string> | (() => Promise<string>),
  handler: "askUser" | "askUserAsync" = "askUser",
): {
  ctx: ToolContext;
  lastOpts: () => AskUserOptions | undefined;
  lastQuestion: () => string;
} {
  let opts: AskUserOptions | undefined;
  let question = "";
  const ctx = {
    [handler]: (q: string, o?: AskUserOptions) => {
      question = q;
      opts = o;
      return typeof answer === "function" ? answer() : Promise.resolve(answer);
    },
  } as unknown as ToolContext;
  return { ctx, lastOpts: () => opts, lastQuestion: () => question };
}

describe("askUserTool", () => {
  it("requires a question", async () => {
    const { ctx } = ctxWith("x");
    expect(await askUserTool({}, ctx)).toContain("question is required");
  });

  it("errors in headless mode (no askUser in ctx)", async () => {
    expect(await askUserTool({ question: "ok?" }, {} as ToolContext)).toContain("headless mode");
  });

  it("forwards a free-text question and returns the answer", async () => {
    const { ctx, lastOpts, lastQuestion } = ctxWith("blue");
    const out = await askUserTool({ question: "favorite color?" }, ctx);
    expect(out).toBe("blue");
    expect(lastQuestion()).toBe("favorite color?");
    // No presentation fields; only the runtime deadline and outcome receiver.
    const { onOutcome, ...rest } = lastOpts() ?? {};
    expect(rest).toEqual({ autoResolveMs: ASK_USER_AUTO_RESOLVE_MS });
    expect(typeof onOutcome).toBe("function");
  });

  it("names its tool call so clients can match the card to the recorded call", async () => {
    const { ctx, lastOpts } = ctxWith("blue");
    await askUserTool({ question: "color?" }, { ...ctx, toolCallId: "call-1" } as ToolContext);
    expect(lastOpts()?.toolCallId).toBe("call-1");
  });

  it("records the host-reported outcome beside the model-facing answer", async () => {
    let opts: AskUserOptions | undefined;
    const ctx = {
      askUser: async (_q: string, o?: AskUserOptions) => {
        opts = o;
        o?.onOutcome?.({ status: "answered", answer: "看到了" });
        return "看到了";
      },
    } as unknown as ToolContext;
    expect(await askUserToolRecorded({ question: "q" }, ctx)).toEqual({
      ok: true,
      result: "看到了",
      question: { status: "answered", answer: "看到了" },
    });
    expect(opts?.onOutcome).toBeDefined();
  });

  it("keeps a timed-out question's model text and records it as unanswered", async () => {
    const reason = "(The user did not answer within 2 minute(s), so the question was skipped.)";
    const ctx = {
      askUser: async (_q: string, o?: AskUserOptions) => {
        o?.onOutcome?.({ status: "timed_out" });
        return reason;
      },
    } as unknown as ToolContext;
    expect(await askUserToolRecorded({ question: "q" }, ctx)).toEqual({
      ok: true,
      result: reason,
      question: { status: "timed_out" },
    });
  });

  it("keeps only a boolean recommended flag on options", async () => {
    const { ctx, lastOpts } = ctxWith("A");
    await askUserTool(
      {
        question: "pick",
        options: [
          { label: "A", description: "first", recommended: true },
          { label: "B", description: "second", recommended: "yes" },
        ],
      },
      ctx,
    );
    expect(lastOpts()?.options).toEqual([
      { label: "A", description: "first", recommended: true },
      { label: "B", description: "second" },
    ]);
  });

  it("parses multiple-choice options + header + multiSelect", async () => {
    const { ctx, lastOpts } = ctxWith("A");
    await askUserTool(
      {
        question: "pick",
        header: "Approach",
        multiSelect: true,
        options: [
          { label: "A", description: "first" },
          { label: "B", description: "second" },
        ],
      },
      ctx,
    );
    const o = lastOpts();
    expect(o?.header).toBe("Approach");
    expect(o?.multiSelect).toBe(true);
    expect(o?.options).toEqual([
      { label: "A", description: "first" },
      { label: "B", description: "second" },
    ]);
  });

  it("strips a model-supplied `tone` so LLM prompts can't self-color (stays neutral)", async () => {
    const { ctx, lastOpts } = ctxWith("A");
    await askUserTool(
      {
        question: "pick",
        options: [
          { label: "A", description: "first", tone: "ok" },
          { label: "B", description: "second", tone: "danger" },
        ],
      },
      ctx,
    );
    // Only label/description survive — no tone key on any option.
    expect(lastOpts()?.options).toEqual([
      { label: "A", description: "first" },
      { label: "B", description: "second" },
    ]);
    for (const o of lastOpts()?.options ?? []) {
      expect("tone" in o).toBe(false);
    }
  });

  it("drops malformed options (missing label/description)", async () => {
    const { ctx, lastOpts } = ctxWith("x");
    await askUserTool(
      { question: "pick", options: [{ label: "A" }, { description: "no label" }, 42] },
      ctx,
    );
    expect(lastOpts()?.options).toBeUndefined(); // none valid → undefined
  });

  it("reports an empty user response distinctly", async () => {
    const { ctx } = ctxWith("");
    expect(await askUserTool({ question: "q" }, ctx)).toContain("empty response");
  });

  it("surfaces an askUser rejection as an error string", async () => {
    const { ctx } = ctxWith(() => Promise.reject(new Error("cancelled")));
    expect(await askUserTool({ question: "q" }, ctx)).toContain("Error asking user: cancelled");
  });
});

describe("askUserAsyncTool", () => {
  it("requires a nonempty string question", async () => {
    const { ctx } = ctxWith("displayed", "askUserAsync");
    for (const args of [{}, { question: 42 }, { question: " " }]) {
      expect(await askUserAsyncTool(args, ctx)).toContain("question is required");
    }
  });

  it("never falls back to the blocking handler when async delivery is unsupported", async () => {
    let asked = false;
    const { ctx } = ctxWith(async () => {
      asked = true;
      return "answer";
    });
    expect(await askUserAsyncTool({ question: "theme?" }, ctx)).toContain(
      "No question was displayed",
    );
    expect(asked).toBe(false);
  });

  it("returns the delivery receipt and forwards a plain question", async () => {
    const { ctx, lastQuestion, lastOpts } = ctxWith("Question q1 displayed", "askUserAsync");
    expect(await askUserAsyncTool({ question: "theme?" }, ctx)).toBe("Question q1 displayed");
    expect(lastQuestion()).toBe("theme?");
    // No presentation fields; only the runtime outcome receiver.
    const { onOutcome, ...rest } = lastOpts() ?? {};
    expect(rest).toEqual({});
    expect(typeof onOutcome).toBe("function");
  });

  it("records the displayed request id so a later answer pairs with this call", async () => {
    let opts: AskUserOptions | undefined;
    const ctx = {
      toolCallId: "call-async",
      askUserAsync: async (_q: string, o?: AskUserOptions) => {
        opts = o;
        o?.onOutcome?.({ status: "asked", requestId: "req-1" });
        return "Question displayed (requestId: req-1).";
      },
    } as unknown as ToolContext;
    expect(await askUserAsyncToolRecorded({ question: "theme?" }, ctx)).toEqual({
      ok: true,
      result: "Question displayed (requestId: req-1).",
      question: { status: "asked", requestId: "req-1" },
    });
    expect(opts?.toolCallId).toBe("call-async");
  });

  it("shares the input schema and strips untrusted option rendering hints", async () => {
    expect(askUserAsyncToolDef.inputSchema).toBe(askUserToolDef.inputSchema);
    const { ctx, lastOpts } = ctxWith("displayed", "askUserAsync");
    await askUserAsyncTool(
      {
        question: "请选择配色",
        header: "配色",
        multiSelect: true,
        optionsOnly: true,
        options: [
          { label: "蓝色", description: "冷色", tone: "ok" },
          { label: "红色", description: "暖色", tone: "danger" },
          { label: "invalid" },
        ],
      },
      ctx,
    );
    const { onOutcome: _onOutcome, ...presented } = lastOpts() ?? {};
    expect(presented).toEqual({
      header: "配色",
      multiSelect: true,
      options: [
        { label: "蓝色", description: "冷色" },
        { label: "红色", description: "暖色" },
      ],
    });
  });

  it("does not label an empty receipt as an empty user answer", async () => {
    const { ctx } = ctxWith("", "askUserAsync");
    expect(await askUserAsyncTool({ question: "theme?" }, ctx)).toContain(
      "no answer has been received",
    );
  });

  it("surfaces delivery failures without claiming the user answered", async () => {
    const { ctx } = ctxWith(() => Promise.reject(new Error("connection closed")), "askUserAsync");
    expect(await askUserAsyncTool({ question: "theme?" }, ctx)).toBe(
      "Error displaying question: connection closed",
    );
  });
});
