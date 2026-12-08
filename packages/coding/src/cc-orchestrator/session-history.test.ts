import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyHistoryToolResult,
  parseClaudeTranscriptLine,
  parseRecentHistory,
  readRecentHistory,
} from "./session-history.js";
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

describe("readRecentHistory", () => {
  it("returns last N user/assistant messages with hasMore", () => {
    const lines = [
      { type: "user", message: { role: "user", content: "first" } },
      { type: "assistant", message: { content: [{ type: "text", text: "reply1" }] } },
      { type: "user", message: { role: "user", content: "second" } },
      { type: "assistant", message: { content: [{ type: "text", text: "reply2" }] } },
    ];
    const { cwd, home, sid } = setup(lines);
    const r = readRecentHistory(cwd, sid, 2, home);
    expect(r.messages.length).toBe(2);
    expect(r.messages[r.messages.length - 1].text).toBe("reply2");
    expect(r.hasMore).toBe(true);
    expect(r.totalCount).toBe(4);
  });
  it("captures assistant tool_use as a tool summary", () => {
    const lines = [
      { type: "user", message: { role: "user", content: "do" } },
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/a.txt" } }] },
      },
    ];
    const { cwd, home, sid } = setup(lines);
    const r = readRecentHistory(cwd, sid, 10, home);
    const a = r.messages.find((m) => m.role === "assistant");
    expect(a?.tools?.[0].name).toBe("Write");
  });
  it("returns full long assistant text without the old 4000-character truncation", () => {
    const longReply = "长回复".repeat(1600);
    const lines = [
      { type: "user", message: { role: "user", content: "tell me everything" } },
      { type: "assistant", message: { content: [{ type: "text", text: longReply }] } },
    ];
    const { cwd, home, sid } = setup(lines);
    const a = readRecentHistory(cwd, sid, 10, home).messages.find((m) => m.role === "assistant");
    expect(a?.text).toBe(longReply);
    expect(a?.text.length).toBeGreaterThan(4000);
  });
  it("captures the FULL tool input as args (e.g. a sub-agent prompt not in the summary whitelist)", () => {
    const input = {
      description: "build X",
      prompt: "一大段子任务 prompt……",
      subagent_type: "general-purpose",
    };
    const lines = [
      { type: "user", message: { role: "user", content: "go" } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Agent", input }] } },
    ];
    const { cwd, home, sid } = setup(lines);
    const a = readRecentHistory(cwd, sid, 10, home).messages.find((m) => m.role === "assistant");
    expect(a?.tools?.[0].name).toBe("Agent");
    // summary is empty (prompt isn't a whitelist key) but the full args survive.
    expect(a?.tools?.[0].summary).toBe("");
    expect(a?.tools?.[0].args).toEqual(input);
  });
  it("pairs tool results onto history tools by id and leaves unanswered calls open", () => {
    const questions = [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }];
    const raw = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t-done", name: "AskUserQuestion", input: { questions } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t-done", content: "answer: Yes" }],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t-open", name: "AskUserQuestion", input: { questions } },
          ],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const tools = parseRecentHistory(raw, 10).messages.flatMap((m) => m.tools ?? []);
    expect(tools.map((t) => [t.id, t.summary, t.result, t.isError])).toEqual([
      ["t-done", "Ship it?", "answer: Yes", false],
      ["t-open", "Ship it?", undefined, undefined],
    ]);
  });
  it("seals ring tools copy-on-write; only question answers keep their text", () => {
    const original = [
      {
        role: "assistant" as const,
        text: "",
        tools: [
          { id: "t1", name: "Bash", summary: "ls" },
          { id: "t2", name: "AskUserQuestion", summary: "Ship it?" },
        ],
      },
    ];
    const ring = original.slice();
    const long = "r".repeat(5000);
    expect(
      applyHistoryToolResult(ring, { type: "tool_result", id: "t1", result: long, isError: true }),
    ).toBe(true);
    // Bash output is not shipped in snapshots: the card only needs "done/failed".
    expect(ring[0].tools?.[0]).toMatchObject({ result: "", isError: true });
    expect(
      applyHistoryToolResult(ring, { type: "tool_result", id: "t2", result: long, isError: false }),
    ).toBe(true);
    expect(ring[0].tools?.[1]).toMatchObject({ result: "r".repeat(1000), isError: false });
    expect(original[0].tools[0]).toEqual({ id: "t1", name: "Bash", summary: "ls" });
    expect(
      applyHistoryToolResult(ring, {
        type: "tool_result",
        id: "gone",
        result: "x",
        isError: false,
      }),
    ).toBe(false);
  });
  it("skips caveat noise; returns empty when session absent", () => {
    expect(
      readRecentHistory("/tmp/none", "nope", 10, mkdtempSync(join(tmpdir(), "h-"))).messages,
    ).toEqual([]);
  });
});

describe("non-object transcript records", () => {
  const healthy = JSON.stringify({ type: "user", message: { content: "healthy question" } });

  it("skips JSON scalars like malformed lines in snapshots and tails", () => {
    for (const record of ["null", "42", '"text"']) {
      expect(parseRecentHistory(`${healthy}\n${record}\n`, 10).messages).toEqual([
        { role: "user", text: "healthy question" },
      ]);
      expect(parseClaudeTranscriptLine(record)).toEqual([]);
    }
  });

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
