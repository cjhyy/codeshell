import { describe, expect, spyOn, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { StreamEvent } from "../../types.js";
import { ModelFacade } from "../../engine/model-facade.js";
import { logger } from "../../logging/logger.js";
import { Transcript } from "../../session/transcript.js";
import { OpenAIClient } from "./openai.js";
import { ModelAttemptBudget, ModelAttemptBudgetError } from "../model-attempt-budget.js";
import { isAbortError } from "../client-base.js";
import { STREAM_WATCHDOG_CONFIG, StreamIdleTimeoutError } from "../stream-watchdog.js";

function send(
  res: ServerResponse,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
) {
  res.write(
    `data: ${JSON.stringify({
      id: "reasoning-fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture-model",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  );
}

async function fixture(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error) => res.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return {
    client: (
      provider = "openai",
      retryMaxAttempts = 1,
      providerKind?: "openrouter",
      attemptTimeoutMs?: number,
    ) =>
      new OpenAIClient(
        {
          provider,
          providerKind,
          model: "fixture-model",
          apiKey: "local-fixture",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        },
        { retryMaxAttempts, timeout: 3_000, attemptTimeoutMs },
        // Full-suite renderer tests install a mini DOM in this process. This
        // client only targets the loopback fixture with a synthetic credential.
        { dangerouslyAllowBrowser: true },
      ),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function assistantBlocks(transcript: Transcript) {
  return transcript
    .getEvents()
    .flatMap((event) =>
      event.type === "message" && event.data.role === "assistant" ? [event.data.content] : [],
    );
}

describe("OpenAI-compatible reasoning over real SSE", () => {
  test("times each physical retry and tool-only activity without retaining provider content", async () => {
    let requests = 0;
    const server = await fixture((_req, res) => {
      if (++requests === 1) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "fixture-provider-error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      send(res, {
        tool_calls: [
          {
            index: 0,
            id: "fixture-private-call",
            type: "function",
            function: { name: "Read", arguments: '{"path":"fixture-private-path"}' },
          },
        ],
      });
      send(res, {}, "tool_calls");
      res.end("data: [DONE]\n\n");
    });
    const debug = spyOn(logger, "debug").mockImplementation(() => {});
    try {
      const response = await server.client("openai", 2).createMessage({
        requestBoundaryId: "logical-fixture",
        usagePurpose: "tool_summary",
        systemPrompt: "fixture-private-prompt",
        messages: [{ role: "user", content: "fixture-private-message" }],
        stream: true,
        onChunk: () => {},
      });
      expect(response.toolCalls).toHaveLength(1);
      expect(response.text).toBe("");
      const entries = debug.mock.calls
        .filter(([name]) => name === "llm.request_timing")
        .map(([, fields]) => fields!);
      expect(entries).toMatchObject([
        {
          logicalRequestId: "logical-fixture",
          purpose: "tool_summary",
          attempt: 1,
          statusCode: 500,
          outcome: "failed",
        },
        {
          logicalRequestId: "logical-fixture",
          purpose: "tool_summary",
          attempt: 2,
          statusCode: 200,
          outcome: "completed",
        },
      ]);
      const [failed, completed] = entries;
      expect(failed?.attemptId).not.toBe(completed?.attemptId);
      expect(failed?.firstActivityAt).toBeUndefined();
      expect(completed?.firstTextAt).toBeUndefined();
      expect(Number(completed?.headersMs)).toBeGreaterThanOrEqual(0);
      expect(Number(completed?.firstActivityMs)).toBeGreaterThanOrEqual(
        Number(completed?.headersMs),
      );
      expect(Number(completed?.durationMs)).toBeGreaterThanOrEqual(
        Number(completed?.firstActivityMs),
      );
      expect(JSON.stringify(entries)).not.toMatch(
        /fixture-private-|fixture-provider-error|local-fixture/,
      );
    } finally {
      debug.mockRestore();
      await server.close();
    }
  });

  for (const provider of ["openai", "deepseek"]) {
    test(`${provider} forwards thinking before completion and persists each field once`, async () => {
      let finish!: () => void;
      const terminal = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const server = await fixture(async (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        send(res, { role: "assistant", reasoning_content: "先检查" });
        await terminal;
        send(res, { reasoning_content: "再处理。", content: "结果。" });
        send(res, {
          tool_calls: [
            {
              index: 0,
              id: "read-fixture",
              type: "function",
              function: { name: "Read", arguments: '{"path":' },
            },
          ],
        });
        send(res, { tool_calls: [{ index: 0, function: { arguments: '"notes.txt"}' } }] });
        send(res, {}, "tool_calls");
        res.end("data: [DONE]\n\n");
      });
      try {
        const transcript = Transcript.inMemory(`reasoning-${provider}`);
        const facade = new ModelFacade(server.client(provider), transcript);
        const events: StreamEvent[] = [];
        let receivedThinking!: () => void;
        const thinking = new Promise<void>((resolve) => {
          receivedThinking = resolve;
        });
        let settled = false;
        const pending = facade
          .call("fixture", [{ role: "user", content: "fixture" }], [], (event) => {
            events.push(event);
            if (event.type === "thinking_delta") receivedThinking();
          })
          .finally(() => {
            settled = true;
          });
        await thinking;
        expect(settled).toBe(false);
        expect(events).toEqual([{ type: "thinking_delta", text: "先检查" }]);
        finish();
        const response = await pending;
        expect(events.filter((event) => event.type === "thinking_delta")).toEqual([
          { type: "thinking_delta", text: "先检查" },
          { type: "thinking_delta", text: "再处理。" },
        ]);
        expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
        expect(events.filter((event) => event.type === "tool_use_start")).toHaveLength(1);
        expect(events.filter((event) => event.type === "tool_use_args_delta")).toHaveLength(1);
        expect(response.text).toBe("结果。");
        expect(response.reasoningContent).toBe("先检查再处理。");
        expect(response.toolCalls).toEqual([
          { id: "read-fixture", toolName: "Read", args: { path: "notes.txt" } },
        ]);
        expect(assistantBlocks(transcript)).toEqual([
          [
            { type: "reasoning", reasoningContent: "先检查再处理。" },
            { type: "text", text: "结果。" },
            { type: "tool_use", id: "read-fixture", name: "Read", input: { path: "notes.txt" } },
          ],
        ]);
      } finally {
        finish();
        await server.close();
      }
    });
  }

  test("a best-effort request with one attempt does not retry a transient provider failure", async () => {
    let attempts = 0;
    const server = await fixture((_req, res) => {
      attempts += 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fixture unavailable" } }));
    });
    try {
      await expect(
        server.client("openai", 3).createMessage({
          systemPrompt: "local test",
          messages: [{ role: "user", content: "local test" }],
          usagePurpose: "tool_summary",
          maxAttempts: 1,
        }),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
    } finally {
      await server.close();
    }
  });

  test("does not infer thinking from answer text or unrelated provider metadata", async () => {
    const server = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      send(res, {
        reasoning_content: null,
        reasoning_details: [{ text: "not part of the supported display field" }],
        content: "<think>ordinary answer text</think>",
      });
      send(res, { reasoning_content: { hidden: "not text" } });
      send(res, {}, "stop");
      res.end("data: [DONE]\n\n");
    });
    try {
      const events: StreamEvent[] = [];
      const transcript = Transcript.inMemory("no-reasoning-fixture");
      const response = await new ModelFacade(server.client(), transcript).call(
        "fixture",
        [],
        [],
        (event) => events.push(event),
      );
      expect(events.filter((event) => event.type === "thinking_delta")).toEqual([]);
      expect(response.reasoningContent).toBeUndefined();
      expect(response.text).toBe("<think>ordinary answer text</think>");
    } finally {
      await server.close();
    }
  });

  test("cancellation after the first thinking delta drops buffered reasoning, text and tools", async () => {
    const server = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      send(res, {
        reasoning_content: "visible before Stop",
        content: "same-chunk late answer",
        tool_calls: [
          {
            index: 0,
            id: "same-chunk",
            type: "function",
            function: { name: "Read", arguments: "{}" },
          },
        ],
      });
      send(res, {
        reasoning_content: "must not appear",
        content: "late answer",
        tool_calls: [
          { index: 0, id: "late", type: "function", function: { name: "Read", arguments: "{}" } },
        ],
      });
      send(res, {}, "stop");
      res.end("data: [DONE]\n\n");
    });
    try {
      const controller = new AbortController();
      const events: StreamEvent[] = [];
      await new ModelFacade(server.client(), Transcript.inMemory("cancel-reasoning-fixture"))
        .call(
          "fixture",
          [],
          [],
          (event) => {
            events.push(event);
            if (event.type === "thinking_delta") controller.abort();
          },
          controller.signal,
        )
        .catch((error) => {
          if (!controller.signal.aborted) throw error;
        });
      expect(events).toEqual([{ type: "thinking_delta", text: "visible before Stop" }]);
    } finally {
      await server.close();
    }
  });

  test("non-streaming fallback retains the provider's complete reasoning separately from answer text", async () => {
    const server = await fixture(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString());
      expect(body.stream).toBeFalsy();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "fallback",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "final answer",
                reasoning_content: "provider final reasoning",
              },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
    try {
      const transcript = Transcript.inMemory("fallback-reasoning-fixture");
      const response = await new ModelFacade(server.client(), transcript).callWithoutStreaming(
        "fixture",
        [],
        [],
      );
      expect(response.text).toBe("final answer");
      expect(response.reasoningContent).toBe("provider final reasoning");
      expect(assistantBlocks(transcript)).toEqual([
        [
          { type: "reasoning", reasoningContent: "provider final reasoning" },
          { type: "text", text: "final answer" },
        ],
      ]);
    } finally {
      await server.close();
    }
  });
});

function failSse(res: ServerResponse) {
  res.end(
    `data: ${JSON.stringify({ error: { message: "fixture interrupted stream", type: "server_error" } })}\n\n`,
  );
}

for (const first of ["thinking", "text", "tool"] as const) {
  test(`does not transparently retry after a ${first} delta escaped`, async () => {
    let requests = 0;
    const server = await fixture((_req, res) => {
      requests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (requests === 1) {
        send(
          res,
          first === "thinking"
            ? { reasoning_content: "partial reasoning" }
            : first === "text"
              ? { content: "partial answer" }
              : {
                  tool_calls: [
                    {
                      index: 0,
                      id: "partial-tool",
                      type: "function",
                      function: { name: "Read", arguments: "{}" },
                    },
                  ],
                },
        );
        failSse(res);
        return;
      }
      // This request would succeed if the client silently replayed the call.
      send(res, { reasoning_content: "different reasoning", content: "different answer" });
      send(res, {}, "stop");
      res.end("data: [DONE]\n\n");
    });
    try {
      const events: StreamEvent[] = [];
      const transcript = Transcript.inMemory(`no-retry-after-${first}`);
      await expect(
        new ModelFacade(server.client("openai", 3), transcript).call("fixture", [], [], (event) =>
          events.push(event),
        ),
      ).rejects.toThrow("fixture interrupted stream");
      expect(requests).toBe(1);
      expect(events.some((event) => "text" in event && event.text?.includes("different"))).toBe(
        false,
      );
      expect(assistantBlocks(transcript)).toEqual([]);
      expect(
        events.filter(
          (event) =>
            event.type ===
            (first === "thinking"
              ? "thinking_delta"
              : first === "text"
                ? "text_delta"
                : "tool_use_start"),
        ),
      ).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
}

test("unused attempts cannot restart a model step after its shared deadline expires", async () => {
  let requests = 0;
  const server = await fixture((_req, res) => {
    requests += 1;
    res.end();
  });
  try {
    const facade = new ModelFacade(server.client(), Transcript.inMemory("attempt-deadline"));
    const attemptBudget = new ModelAttemptBudget(3, 5);
    const signal = attemptBudget.signal();
    if (!signal.aborted) await once(signal, "abort");
    await expect(
      facade.callWithoutStreaming("fixture", [], [], undefined, { attemptBudget }),
    ).rejects.toThrow("deadline expired");
    expect(attemptBudget.remaining).toBe(3);
    expect(requests).toBe(0);
  } finally {
    await server.close();
  }
});

test("streaming and fallback share the same physical attempt budget", async () => {
  let requests = 0;
  const server = await fixture(async (_req, res) => {
    if (++requests === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      send(res, { content: "partial" });
      await Bun.sleep(25);
      res.destroy();
      return;
    }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "replacement unavailable" } }));
  });
  const debug = spyOn(logger, "debug").mockImplementation(() => {});
  try {
    const facade = new ModelFacade(
      server.client("openai", 3),
      Transcript.inMemory("attempt-budget"),
    );
    const attemptBudget = facade.createAttemptBudget();
    const recording = { attemptBudget };
    const events: StreamEvent[] = [];
    await expect(
      facade.call("fixture", [], [], (event) => events.push(event), undefined, recording),
    ).rejects.toThrow();
    expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "partial" }));
    expect(attemptBudget.remaining).toBe(2);
    await expect(
      facade.callWithoutStreaming("fixture", [], [], undefined, recording),
    ).rejects.toThrow();
    expect(attemptBudget.remaining).toBe(0);
    await expect(
      facade.callWithoutStreaming("fixture", [], [], undefined, recording),
    ).rejects.toThrow("attempt budget exhausted");
    expect(requests).toBe(3);
    const timing = debug.mock.calls
      .filter(([name]) => name === "llm.request_timing")
      .map(([, fields]) => fields);
    expect(timing).toHaveLength(requests);
    expect(timing.map((entry) => entry?.logicalRequestId)).toEqual(
      Array(requests).fill(attemptBudget.logicalRequestId),
    );
    expect(timing.map((entry) => entry?.attempt)).toEqual([1, 2, 3]);
  } finally {
    debug.mockRestore();
    await server.close();
  }
});

test("still retries transient stream errors before the first visible delta", async () => {
  let requests = 0;
  const server = await fixture((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests === 1) {
      failSse(res);
      return;
    }
    send(res, { reasoning_content: "complete reasoning", content: "complete answer" });
    send(res, {}, "stop");
    res.end("data: [DONE]\n\n");
  });
  try {
    const events: StreamEvent[] = [];
    const transcript = Transcript.inMemory("retry-before-first-delta");
    const response = await new ModelFacade(server.client("openai", 3), transcript).call(
      "fixture",
      [],
      [],
      (event) => events.push(event),
    );
    expect(requests).toBe(2);
    expect(response.reasoningContent).toBe("complete reasoning");
    expect(response.text).toBe("complete answer");
    expect(events.filter((event) => event.type === "thinking_delta")).toEqual([
      { type: "thinking_delta", text: "complete reasoning" },
    ]);
    expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
    expect(assistantBlocks(transcript)).toHaveLength(1);
  } finally {
    await server.close();
  }
});

for (const method of ["call", "callWithoutStreaming"] as const)
  test(`${method}: an expired step budget is a model failure, not a caller Stop`, async () => {
    const server = await fixture(() => {
      // Accept the request and never answer: a wedged provider.
    });
    try {
      const facade = new ModelFacade(
        server.client("openai", 3),
        Transcript.inMemory("budget-stop"),
      );
      const attemptBudget = new ModelAttemptBudget(3, 150);
      const caller = new AbortController();
      const error = await (
        method === "call"
          ? facade.call("fixture", [], [], () => {}, caller.signal, { attemptBudget })
          : facade.callWithoutStreaming("fixture", [], [], caller.signal, { attemptBudget })
      ).catch((failure: unknown) => failure);
      expect(caller.signal.aborted).toBe(false);
      expect(error).toBeInstanceOf(ModelAttemptBudgetError);
      expect(isAbortError(error)).toBe(false);
    } finally {
      await server.close();
    }
  });

test("a caller Stop during a budgeted request remains a cancellation", async () => {
  const server = await fixture(() => {});
  try {
    const facade = new ModelFacade(server.client("openai", 3), Transcript.inMemory("caller-stop"));
    const attemptBudget = new ModelAttemptBudget(3, 60_000);
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 50);
    const error = await facade
      .call("fixture", [], [], () => {}, caller.signal, { attemptBudget })
      .catch((failure: unknown) => failure);
    // The SDK may wrap the abort; the run's own signal is what turn-loop checks.
    expect(caller.signal.aborted).toBe(true);
    expect(error).not.toBeInstanceOf(ModelAttemptBudgetError);
  } finally {
    await server.close();
  }
});

const pendingCall = {
  index: 0,
  id: "test-tool",
  type: "function",
  function: { name: "Read", arguments: '{"path":"x"}' },
};
for (const delta of [
  { reasoning: "fixture" },
  { content: "unfinished" },
  { tool_calls: [pendingCall] },
]) {
  test(
    "a run deadline after " + Object.keys(delta)[0] + " cannot commit an unfinished response",
    async () => {
      const server = await fixture((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        send(res, delta);
      });
      try {
        const transcript = Transcript.inMemory("deadline-test");
        const facade = new ModelFacade(server.client("openai", 3), transcript);
        const attemptBudget = new ModelAttemptBudget(3, 60_000, undefined, Date.now() + 250);
        await expect(
          facade.call("test", [], [], () => {}, undefined, { attemptBudget }),
        ).rejects.toBeInstanceOf(ModelAttemptBudgetError);
        expect(attemptBudget.remaining).toBe(2);
        expect(assistantBlocks(transcript)).toEqual([]);
      } finally {
        await server.close();
      }
    },
  );
}
test("a stream gone silent leaves capacity for a replacement, without persisting partial tools", async () => {
  let n = 0;
  const { idleTimeoutMs } = STREAM_WATCHDOG_CONFIG;
  STREAM_WATCHDOG_CONFIG.idleTimeoutMs = 250;
  const server = await fixture((_req, res) => {
    if (++n === 1) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      send(res, { tool_calls: [pendingCall] });
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        }),
      );
    }
  });
  try {
    const transcript = Transcript.inMemory("silent-stream");
    const facade = new ModelFacade(server.client("openai", 3), transcript);
    const attemptBudget = facade.createAttemptBudget();
    await expect(
      facade.call("test", [], [], () => {}, undefined, { attemptBudget }),
    ).rejects.toBeInstanceOf(StreamIdleTimeoutError);
    expect(attemptBudget.hasCapacity()).toBe(true);
    expect(assistantBlocks(transcript)).toEqual([]);
    const reply = await facade.callWithoutStreaming("test", [], [], undefined, { attemptBudget });
    expect(reply.text).toBe("done");
    expect(attemptBudget.remaining).toBe(1);
    expect(n).toBe(2);
  } finally {
    STREAM_WATCHDOG_CONFIG.idleTimeoutMs = idleTimeoutMs;
    await server.close();
  }
});
for (const stream of [true, false]) {
  test("OpenRouter structured reasoning survives a tool round trip, stream=" + stream, async () => {
    const requests: any[] = [];
    const details = [
      { type: "reasoning.text", index: 0, text: "first part", signature: "sig" },
      { type: "reasoning.encrypted", index: 1, data: "opaque" },
    ];
    const server = await fixture(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (requests.length === 1 && stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        send(res, { reasoning: "first", reasoning_details: [{ ...details[0], text: "first" }] });
        send(res, {
          reasoning: " part",
          reasoning_details: [{ index: 0, text: " part" }, details[1]],
        });
        send(res, { tool_calls: [pendingCall] }, "tool_calls");
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message:
                requests.length === 1
                  ? {
                      role: "assistant",
                      reasoning: "first part",
                      reasoning_details: details,
                      tool_calls: [pendingCall],
                    }
                  : { role: "assistant", content: "done" },
              finish_reason: requests.length === 1 ? "tool_calls" : "stop",
            },
          ],
        }),
      );
    });
    try {
      const transcript = Transcript.inMemory("router");
      const facade = new ModelFacade(server.client("openai", 1, "openrouter"), transcript);
      if (stream) await facade.call("test", [], [], () => {});
      else await facade.callWithoutStreaming("test", [], []);
      const blocks = JSON.parse(JSON.stringify(assistantBlocks(transcript)[0]));
      const history = () => [
        { role: "assistant" as const, content: blocks },
        {
          role: "user" as const,
          content: [{ type: "tool_result" as const, tool_use_id: "test-tool", content: "result" }],
        },
      ];
      await facade.callWithoutStreaming("test", history(), []);
      const assistant = (i: number) =>
        requests[i].messages.find((m: any) => m.role === "assistant");
      expect(assistant(1).reasoning_details).toEqual(details);
      expect(assistant(1).reasoning_content).toBeUndefined();
      expect(assistant(1).reasoning).toBeUndefined();
      const sameRoute = server.client("openai", 1, "openrouter");
      const elsewhere = new ModelFacade(sameRoute, Transcript.inMemory("copy"));
      await elsewhere.callWithoutStreaming("test", history(), []);
      expect(assistant(2).reasoning_details).toBeUndefined();
      await new ModelFacade(sameRoute, transcript).callWithoutStreaming("test", history(), []);
      expect(assistant(3).reasoning_details).toEqual(details);
      await new ModelFacade(server.client(), Transcript.inMemory("other")).callWithoutStreaming(
        "test",
        history(),
        [],
      );
      expect(assistant(4).reasoning_details).toBeUndefined();
      blocks.find((b: any) => b.type === "tool_use").input.path = "different";
      await facade.callWithoutStreaming("test", history(), []);
      expect(assistant(5).reasoning_details).toBeUndefined();
    } finally {
      await server.close();
    }
  });
}

test("a completed continuation persists the combined assistant text once", async () => {
  let n = 0;
  const server = await fixture((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const first = ++n === 1;
    send(res, { content: first ? "part one " : "part two" }, first ? "length" : "stop");
    res.end("data: [DONE]\n\n");
  });
  try {
    const transcript = Transcript.inMemory("continuation-test");
    const facade = new ModelFacade(server.client(), transcript);
    const first = await facade.call("test", [], [], () => {});
    expect(assistantBlocks(transcript)).toEqual([]);
    await facade.call("test", [], [], () => {}, undefined, { continuationPrefix: first.text });
    expect(assistantBlocks(transcript)).toEqual(["part one part two"]);
  } finally {
    await server.close();
  }
});

for (const finish of [null, "vendor_unrecognized", "stop"]) {
  test("missing or contradictory nonstream terminal cannot commit a tool: " + finish, async () => {
    const server = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: "assistant", tool_calls: [pendingCall] }, finish_reason: finish },
          ],
        }),
      );
    });
    try {
      const transcript = Transcript.inMemory("bad-fallback");
      const facade = new ModelFacade(server.client(), transcript);
      await expect(facade.callWithoutStreaming("test", [], [])).rejects.toThrow();
      expect(assistantBlocks(transcript)).toEqual([]);
    } finally {
      await server.close();
    }
  });
}

test("per-run limits respect cleanup, legacy deadlines, retry and the earliest parent limit", async () => {
  const server = await fixture(() => {});
  try {
    const facade = new ModelFacade(server.client("openai", 3), Transcript.inMemory("budget"));
    const extended = facade.createAttemptBudget({ attemptTimeoutMs: 480_000 });
    expect(extended.stepTimeoutMs).toBe(540_000);
    expect(extended.attemptTimeoutMs).toBe(480_000);
    const capped = facade.createAttemptBudget({
      deadlineAt: Date.now() + 35_000,
      cleanupReserveMs: 20_000,
    });
    expect(capped.remainingMs).toBeLessThanOrEqual(15_000);
    expect(capped.remainingMs).toBeGreaterThan(14_000);
    expect(capped.deadlineCause).toBe("run_deadline");
    const normal = facade.createAttemptBudget();
    expect(normal.stepTimeoutMs).toBe(180_000);
    expect(normal.remaining).toBe(3);
    const legacy = new OpenAIClient(
      { provider: "openai", model: "offline", apiKey: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      { modelDeadlineAt: Date.now() + 10_000 },
      { dangerouslyAllowBrowser: true },
    );
    const bounded = new ModelFacade(legacy, Transcript.inMemory("legacy")).createAttemptBudget({
      deadlineAt: Date.now() + 40_000,
      cleanupReserveMs: 20_000,
    });
    expect(bounded.remainingMs).toBeLessThanOrEqual(10_000);
    expect(bounded.remainingMs).toBeGreaterThan(9_000);
    expect(
      new ModelFacade(server.client(), Transcript.inMemory("once")).createAttemptBudget({
        attemptTimeoutMs: 700,
      }).stepTimeoutMs,
    ).toBe(700);
  } finally {
    await server.close();
  }
});

test("sensitive results have only one physical attempt on a transient error", async () => {
  let count = 0;
  const server = await fixture((_req, res) => {
    count++;
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "fixture unavailable" } }));
  });
  try {
    const facade = new ModelFacade(server.client("openai", 3), Transcript.inMemory("once"));
    const attemptBudget = facade.createAttemptBudget(undefined, true);
    await expect(
      facade.call("test", [], [], () => {}, undefined, { attemptBudget }),
    ).rejects.toThrow();
    expect(count).toBe(1);
    expect(attemptBudget.remaining).toBe(0);
  } finally {
    await server.close();
  }
});

test.each([false, true])(
  "explicit Chat refusal with mixed tools cannot dispatch, streaming=%s",
  async (stream) => {
    const server = await fixture((_req, res) => {
      const message = { refusal: "declined", tool_calls: [pendingCall] };
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        send(res, message, "stop");
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }));
      }
    });
    try {
      const result = await server
        .client()
        .createMessage({ systemPrompt: "test", messages: [], stream, onChunk: () => {} });
      expect(result).toMatchObject({ text: "declined", stopReason: "refusal", toolCalls: [] });
    } finally {
      await server.close();
    }
  },
);
