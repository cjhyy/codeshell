import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeTranscriptLine } from "./session-history.js";
import { TranscriptStreamEvents } from "./transcript-stream-events.js";
import { discoverSessions, encodeCwd } from "./session-discovery.js";

function setup(lines: object[]): { cwd: string; home: string; sid: string } {
  const home = mkdtempSync(join(tmpdir(), "claude-home-"));
  const cwd = "/tmp/proj";
  const sid = "sess-1111";
  const dir = join(home, "projects", encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { cwd, home, sid };
}

it("keeps long replies and full tool inputs, pairing only the answered CLI call", () => {
  const stream = new TranscriptStreamEvents("claude-code");
  const text = "a".repeat(9000);
  const input = { prompt: text, model: "test" };
  const events = stream.events({
    type: "assistant",
    message: {
      id: "a",
      content: [
        { type: "text", text },
        { type: "tool_use", id: "open", name: "Agent", input },
        {
          type: "tool_use",
          id: "asked",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Which?" }] },
        },
      ],
    },
  });
  expect(events).toMatchObject([
    { type: "text_delta", text },
    { type: "tool_use_start", toolCall: { id: "open", args: input } },
    {
      type: "tool_use_start",
      toolCall: { id: "asked", args: { questions: [{ question: "Which?" }] } },
    },
  ]);
  expect(
    stream.events({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "asked", content: [{ type: "text", text }] }],
      },
    }),
  ).toMatchObject([
    { type: "tool_result", result: { id: "asked", toolName: "AskUserQuestion", result: text } },
  ]);
  expect(
    stream.events({ type: "user", message: { content: "<local-command-caveat>hidden" } }),
  ).toEqual([]);
  for (const scalar of [null, 42, "text"]) expect(stream.events(scalar)).toEqual([]);
});

describe("non-object transcript records", () => {
  const healthy = JSON.stringify({ type: "user", message: { content: "healthy question" } });

  it("keeps a session with a null record discoverable", () => {
    const { cwd, home, sid } = setup([{ type: "user", message: { content: "listed" } }]);
    const file = join(home, "projects", encodeCwd(cwd), `${sid}.jsonl`);
    writeFileSync(file, `null\n${healthy}\n`);
    expect(discoverSessions(cwd, home).map((s) => s.firstMessage)).toEqual(["healthy question"]);
  });
});

describe("parseClaudeTranscriptLine", () => {
  it("maps appended user, assistant, tool and result lines", () => {
    expect(
      parseClaudeTranscriptLine(
        JSON.stringify({ type: "user", message: { content: "keep going" } }),
      ),
    ).toEqual([{ type: "user", text: "keep going" }]);
    expect(
      parseClaudeTranscriptLine(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "working" },
              { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/a" } },
            ],
            stop_reason: "tool_use",
          },
        }),
      ),
    ).toEqual([
      { type: "assistant", text: "working" },
      {
        type: "tool",
        id: "tool-1",
        name: "Read",
        summary: "/a",
        args: { file_path: "/a" },
      },
    ]);
    expect(
      parseClaudeTranscriptLine(
        JSON.stringify({
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-1",
                content: "done",
                is_error: false,
              },
            ],
          },
        }),
      ),
    ).toEqual([{ type: "tool_result", id: "tool-1", result: "done", isError: false }]);
  });

  it("previews AskUserQuestion by its first question, keeping the count under the cut", () => {
    const ask = (questions: unknown[]) =>
      parseClaudeTranscriptLine(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions } },
            ],
          },
        }),
      )[0];
    const option = { label: "A", description: "first" };
    expect(ask([{ question: "Which database?", options: [option] }])).toMatchObject({
      name: "AskUserQuestion",
      summary: "Which database?",
    });
    const long = "x".repeat(300);
    const summary = (ask([{ question: long }, { question: "b" }, { question: "c" }]) as any)
      .summary as string;
    expect(summary.length).toBe(120);
    expect(summary.endsWith(" (+2)")).toBe(true);
    expect((ask([]) as any).summary).toBe("");
  });
});
