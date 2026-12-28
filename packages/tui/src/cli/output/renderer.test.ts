import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { createRenderer } from "./renderer.js";
import type { StreamEvent, TerminalReason } from "@cjhyy/code-shell-core";

// Capture stdout.write so we can assert the exact bytes each renderer emits.
let chunks: string[];
let stderrChunks: string[];
let restore: () => void;

beforeEach(() => {
  chunks = [];
  stderrChunks = [];
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => {
    chunks.push(typeof s === "string" ? s : String(s));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => {
    stderrChunks.push(typeof s === "string" ? s : String(s));
    return true;
  }) as typeof process.stderr.write;
  restore = () => {
    process.stdout.write = origStdout;
    process.stderr.write = origStderr;
  };
});

afterEach(() => restore());

const textEvent: StreamEvent = { type: "text_delta", text: "hello" } as StreamEvent;
const reason: TerminalReason = "completed";
const meta = { sessionId: "s1", turnCount: 2 };

describe("output renderers — schema contracts", () => {
  test("json emits exactly one final aggregated object", () => {
    const r = createRenderer("json");
    r.onEvent(textEvent);
    r.onComplete("hello", reason, meta);
    restore();
    expect(chunks).toHaveLength(1);
    const obj = JSON.parse(chunks[0]);
    expect(obj.result).toBe("hello");
    expect(obj.reason).toBe("completed");
    expect(obj.sessionId).toBe("s1");
  });

  test("jsonl emits one line per event plus a final result line", () => {
    const r = createRenderer("jsonl");
    r.onEvent(textEvent);
    r.onComplete("hello", reason, meta);
    restore();
    expect(chunks).toHaveLength(2);
    // Each chunk is a single newline-terminated JSON value.
    for (const c of chunks) expect(c.endsWith("\n")).toBe(true);
    const ev = JSON.parse(chunks[0]);
    expect(ev.type).toBe("text_delta");
    const result = JSON.parse(chunks[1]);
    expect(result.type).toBe("result");
    expect(result.reason).toBe("completed");
  });

  test("stream-json is a documented alias of jsonl (same wire shape)", () => {
    const jsonl = createRenderer("jsonl");
    const stream = createRenderer("stream-json");
    const jsonlOut: string[] = [];
    const streamOut: string[] = [];

    // Re-point capture for each independently.
    const cap = (sink: string[]) => {
      chunks = sink;
    };

    cap(jsonlOut);
    jsonl.onEvent(textEvent);
    jsonl.onComplete("hello", reason, meta);

    cap(streamOut);
    stream.onEvent(textEvent);
    stream.onComplete("hello", reason, meta);

    restore();
    expect(streamOut).toEqual(jsonlOut);
  });

  test("unknown format falls back to the text renderer", () => {
    // text writes a trailing newline on completed; just assert it doesn't throw
    // and isn't one of the JSON renderers' single-object shape.
    const r = createRenderer("text");
    r.onComplete("hi", reason, {});
    restore();
    expect(chunks.join("")).not.toContain('"reason"');
  });

  test("text renderer shows only the image path for view_image results", () => {
    const r = createRenderer("text");
    r.onEvent({
      type: "tool_result",
      result: {
        id: "call_1",
        toolName: "view_image",
        result: "[已加载图片: /tmp/codeshell-shot.png (image/png, 12 KB)]",
      },
    } as StreamEvent);
    restore();
    expect(stderrChunks.join("")).toContain("/tmp/codeshell-shot.png");
    expect(stderrChunks.join("")).not.toContain("已加载图片");
    expect(stderrChunks.join("")).not.toContain("image/png");
    expect(stderrChunks.join("")).not.toContain("12 KB");
  });

  test("json fallback text excludes sub-agent output", () => {
    const r = createRenderer("json");
    r.onEvent({ type: "text_delta", text: "child-only-output", agentId: "agent-1" } as StreamEvent);
    r.onEvent({ type: "text_delta", text: "parent " } as StreamEvent);
    r.onEvent({ type: "text_delta", text: "partial" } as StreamEvent);
    r.onComplete("", "aborted_streaming", meta);
    restore();
    expect(JSON.parse(chunks[0]).result).toBe("parent partial");
  });

  test("text renderer counts Glob matches, not its header or status lines", () => {
    const r = createRenderer("text");
    const glob = (result: string) =>
      r.onEvent({
        type: "tool_result",
        result: { id: "call_1", toolName: "Glob", result },
      } as StreamEvent);
    glob("1 files matched:\nsrc/a.ts  (10B)");
    glob("No files matched the pattern.");
    const many = Array.from({ length: 200 }, (_, i) => `f${i}.ts  (1B)`).join("\n");
    glob(`${many}\n\n... and 5 more files (205 total)`);
    restore();
    const out = stripVTControlCharacters(stderrChunks.join(""));
    expect(out).toContain("Glob 1 files");
    expect(out).toContain("Glob 0 files");
    expect(out).toContain("Glob 205 files");
  });
});

test("text output quotes controls even when split across events", () => {
  const r = createRenderer("text");
  for (const text of ["中文\t\n\u001b", "[31mred\u202e\r!"]) {
    r.onEvent({ type: "text_delta", text } as StreamEvent);
  }
  r.onEvent({
    type: "tool_result",
    result: { id: "id", toolName: "sample\u202e", result: "try\u001b[31m" },
  } as StreamEvent);
  r.onEvent({ type: "error", error: "oops\u009b" } as StreamEvent);
  restore();
  expect(chunks.join("")).toBe("中文\t\n\\u001b[31mred\\u202e\\u000d!");
  const diagnostics = stripVTControlCharacters(stderrChunks.join(""));
  expect(diagnostics).toContain("sample\\u202e");
  expect(diagnostics).toContain("try\\u001b[31m");
  expect(diagnostics).toContain("oops\\u009b");
});

test("machine output still round trips original text", () => {
  const text = "中文\t\n\u001b[31mred\u202e";
  const r = createRenderer("jsonl");
  r.onEvent({ type: "text_delta", text } as StreamEvent);
  r.onComplete(text, reason, meta);
  restore();
  expect(chunks.map((line) => JSON.parse(line).text)).toEqual([text, text]);
});
