import { describe, it, expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCodexSessionsForCwds } from "./codex-session-discovery.js";
import { findCodexRolloutFile, codexRolloutLines } from "./codex-rollout-file.js";
import { parseCodexTranscriptLine } from "./codex-session-history.js";
import { TranscriptStreamEvents } from "./transcript-stream-events.js";
/** Build one codex rollout JSONL file under <home>/sessions/YYYY/MM/DD/. */
function writeRollout(
  codexHome: string,
  datePath: string,
  fileName: string,
  lines: unknown[],
): void {
  const dir = join(codexHome, "sessions", datePath);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
const metaLine = (id: string, cwd: string, timestamp = "2026-06-24T03:31:03.000Z") => ({
  timestamp,
  type: "session_meta",
  payload: { id, cwd, timestamp },
});
const userItem = (text: string) => ({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});
const multipartUserItem = (texts: string[]) => ({
  type: "response_item",
  payload: {
    type: "message",
    role: "user",
    content: texts.map((text) => ({ type: "input_text", text })),
  },
});
const assistantItem = (text: string) => ({
  type: "response_item",
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});
const functionCall = (name: string, args: object) => ({
  type: "response_item",
  payload: { type: "function_call", name, arguments: JSON.stringify(args), call_id: "c1" },
});
const customToolCall = (name: string, input: string) => ({
  type: "response_item",
  payload: { type: "custom_tool_call", name, input, call_id: "c2" },
});

describe("Codex CLI records", () => {
  const events = (items: object[]) => {
    const stream = new TranscriptStreamEvents("codex");
    return items.flatMap((item) => stream.events(item));
  };
  it("retains complete function and custom tool inputs", () => {
    const args = { cmd: "pwd", workdir: "/project" };
    const patch = "patch".repeat(2000);
    expect(
      events([functionCall("exec_command", args), customToolCall("apply_patch", patch)]),
    ).toMatchObject([
      { type: "tool_use_start", toolCall: { id: "c1", args } },
      { type: "tool_use_start", toolCall: { id: "c2", args: { input: patch } } },
    ]);
  });
  it("keeps the real input when Codex stores it beside injected context parts", () => {
    expect(
      events([
        multipartUserItem([
          "<recommended_plugins>hidden</recommended_plugins>",
          "# AGENTS.md instructions for /tmp/proj\n<INSTRUCTIONS>hidden</INSTRUCTIONS>",
          "<environment_context><cwd>/tmp/proj</cwd></environment_context>",
          "真正的用户输入",
        ]),
        assistantItem("收到"),
      ]),
    ).toEqual([
      { type: "session_user_message", text: "真正的用户输入" },
      { type: "text_delta", text: "收到" },
    ]);
  });
  it("hides Page context in history and live tails while preserving assistant text", () => {
    const emptyPage =
      '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
    const selectedPage =
      '<external_codex_apps_open_page>{"page_id":"page-123"}</external_codex_apps_open_page>';
    const assistantText = `${emptyPage}\n这是 Page 上下文标记。`;
    const items = [
      userItem(emptyPage),
      userItem(selectedPage),
      userItem("查看这段对话"),
      assistantItem(assistantText),
    ];
    expect(events(items)).toEqual([
      { type: "session_user_message", text: "查看这段对话" },
      { type: "text_delta", text: assistantText },
    ]);
  });
  it("keeps user input beside repeated Page context in the same or separate parts", () => {
    const pageContext =
      '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
    const items = [
      userItem(`  ${pageContext}\n${pageContext}\n为什么老是显示这个`),
      multipartUserItem([
        pageContext,
        "<environment_context>hidden</environment_context>",
        pageContext,
        "保留真正的用户输入",
      ]),
    ];
    expect(events(items)).toEqual([
      { type: "session_user_message", text: "为什么老是显示这个" },
      { type: "session_user_message", text: "保留真正的用户输入" },
    ]);
  });

  it("preserves literal and incomplete Page markers and accepts string content", () => {
    const pageContext =
      '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
    for (const text of [
      `请解释这个标记：${pageContext}`,
      `\`\`\`xml\n${pageContext}\n\`\`\``,
      '<external_codex_apps_open_page>{"page_id":null}',
    ]) {
      expect(parseCodexTranscriptLine(JSON.stringify(userItem(text)))).toEqual([
        { type: "user", text },
      ]);
    }
    expect(
      parseCodexTranscriptLine(
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: `${pageContext}\nstring prompt` },
        }),
      ),
    ).toEqual([{ type: "user", text: "string prompt" }]);
  });

  it("reads the newest resumed rollout of a thread, matching the room list", async () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/resumed";
    const id = "id-resumed";
    writeRollout(home, "2026/10/16", "rollout-a.jsonl", [metaLine(id, cwd), userItem("A")]);
    writeRollout(home, "2026/10/16", "rollout-b.jsonl", [metaLine(id, cwd), userItem("B")]);
    const fileA = join(home, "sessions", "2026/10/16", "rollout-a.jsonl");
    const fileB = join(home, "sessions", "2026/10/16", "rollout-b.jsonl");
    const older = new Date("2026-10-16T00:00:00Z");
    const newer = new Date("2026-10-17T00:00:00Z");
    // Exercise both mtime orders so the result cannot depend on readdir order.
    for (const [oldFile, newFile, newest] of [
      [fileA, fileB, "B"],
      [fileB, fileA, "A"],
    ] as const) {
      utimesSync(oldFile, older, older);
      utimesSync(newFile, newer, newer);
      const list = await listCodexSessionsForCwds([cwd], home);
      expect(list.sessions.map((s) => s.firstMessage)).toEqual([newest]);
      expect(findCodexRolloutFile(home, cwd, id)).toBe(newFile);
    }
  });
});

describe("findCodexRolloutFile", () => {
  it("opens only the requested modern rollout metadata, regardless of unrelated history", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/requested";
    const id = "019e8971-b4ce-7582-9d44-bb3a9253c331";
    for (let index = 0; index < 80; index++) {
      const other = `019e8971-b4ce-7582-9d44-${index.toString(16).padStart(12, "0")}`;
      writeRollout(home, "2026/06/20", `rollout-2026-06-20T00-00-00-${other}.jsonl`, [
        metaLine(other, cwd),
      ]);
    }
    const filename = `rollout-2026-06-24T00-00-00-${id}.jsonl`;
    writeRollout(home, "2026/06/24", filename, [metaLine(id, cwd), userItem("latest")]);
    const open = spyOn(fs, "openSync");
    try {
      expect(findCodexRolloutFile(home, cwd, id)).toBe(
        join(home, "sessions", "2026/06/24", filename),
      );
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  it("reuses candidate paths and discovers a new resumed file immediately", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-rollout-cache-"));
    const cwd = "/repo";
    const id = "019e8971-b4ce-7582-9d44-bb3a9253c331";
    const first = "rollout-first-" + id + ".jsonl";
    writeRollout(home, "2026/06/24", first, [metaLine(id, cwd)]);
    const original = join(home, "sessions/2026/06/24", first);
    expect(findCodexRolloutFile(home, cwd, id)).toBe(original);
    const directories = spyOn(fs, "readdirSync");
    const opens = spyOn(fs, "openSync");
    try {
      expect(findCodexRolloutFile(home, cwd, id)).toBe(original);
      expect(findCodexRolloutFile(home, "/foreign", id)).toBeUndefined();
      expect(directories).not.toHaveBeenCalled();
      expect(opens).not.toHaveBeenCalled();
      writeRollout(home, "2026/07/01", "rollout-resume.jsonl", [metaLine(id, cwd)]);
      const resumed = join(home, "sessions/2026/07/01/rollout-resume.jsonl");
      utimesSync(resumed, new Date("2030-01-01"), new Date("2030-01-01"));
      expect(findCodexRolloutFile(home, cwd, id)).toBe(resumed);
      fs.unlinkSync(resumed);
      expect(findCodexRolloutFile(home, cwd, id)).toBe(original);
      fs.renameSync(original, original + ".moved");
      expect(findCodexRolloutFile(home, cwd, id)).toBeUndefined();
    } finally {
      directories.mockRestore();
      opens.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("streams split UTF-8 and an unterminated final line, without loading the file at once", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-rollout-lines-"));
    const cwd = "/repo";
    const id = "same-thread";
    const filename = "rollout-stream.jsonl";
    writeRollout(home, "2026/06/24", filename, [metaLine(id, cwd)]);
    const file = join(home, "sessions/2026/06/24", filename);
    // Position the first byte of the three-byte character at the end of a read.
    const prefix = JSON.stringify(userItem("MARK")).split("MARK")[0];
    const pad = "a".repeat(65535 - fs.statSync(file).size - Buffer.byteLength(prefix));
    const text = pad + "界";
    const lines = [
      userItem(text),
      ...Array.from({ length: 50 }, (_, i) => assistantItem("row " + i)),
    ];
    fs.appendFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
    const wholeFile = spyOn(fs, "readFileSync");
    try {
      const records = Array.from(codexRolloutLines(file, cwd, id), (line) => JSON.parse(line));
      expect(records).toEqual(lines);
      expect(wholeFile).not.toHaveBeenCalled();
    } finally {
      wholeFile.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("validates metadata and keeps newer renamed rollouts with canonical cwd matches", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/requested";
    const id = "019e8971-b4ce-7582-9d44-bb3a9253c331";
    const filename = `rollout-2026-06-24T00-00-00-${id}.jsonl`;
    writeRollout(home, "2026/06/24", filename, [metaLine("different-id", cwd)]);
    expect(findCodexRolloutFile(home, cwd, id)).toBeUndefined();
    writeRollout(home, "2026/06/24", filename, [metaLine(id, "/tmp/different")]);
    expect(findCodexRolloutFile(home, cwd, id)).toBeUndefined();
    writeRollout(home, "2026/06/24", filename, [metaLine(id, `${cwd}/`)]);
    writeRollout(home, "2026/06/25", "rollout-renamed.jsonl", [metaLine(id, cwd)]);
    const original = join(home, "sessions", "2026/06/24", filename);
    const renamed = join(home, "sessions", "2026/06/25", "rollout-renamed.jsonl");
    const older = new Date("2026-06-24T00:00:00Z");
    const newer = new Date("2026-06-25T00:00:00Z");
    utimesSync(original, older, older);
    utimesSync(renamed, newer, newer);
    expect(findCodexRolloutFile(home, cwd, id)).toBe(renamed);
    utimesSync(original, newer, newer);
    utimesSync(renamed, older, older);
    expect(findCodexRolloutFile(home, cwd, id)).toBe(original);
  });
});

describe("parseCodexTranscriptLine", () => {
  it("maps appended rollout messages, tools, results and turn completion", () => {
    expect(parseCodexTranscriptLine(JSON.stringify(assistantItem("live output")))).toEqual([
      { type: "assistant", text: "live output" },
    ]);
    expect(
      parseCodexTranscriptLine(JSON.stringify(functionCall("exec_command", { cmd: "pwd" }))),
    ).toEqual([
      {
        type: "tool",
        id: "c1",
        name: "exec_command",
        summary: "pwd",
        args: { cmd: "pwd" },
      },
    ]);
    expect(
      parseCodexTranscriptLine(
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call_output", call_id: "c1", output: "ok" },
        }),
      ),
    ).toEqual([{ type: "tool_result", id: "c1", result: "ok", isError: false }]);
    expect(
      parseCodexTranscriptLine(
        JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
      ),
    ).toEqual([{ type: "turn_end", reason: "completed" }]);
  });
});
