import { describe, it, expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCodexSessionsForCwds } from "./codex-session-discovery.js";
import {
  findCodexRolloutFile,
  parseCodexTranscriptLine,
  readCodexRecentHistory,
} from "./codex-session-history.js";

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

describe("readCodexRecentHistory", () => {
  it("returns last N user/assistant messages with hasMore", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/proj";
    const id = "019e8971-b4ce-7582-9d44-bb3a9253c331";
    writeRollout(home, "2026/06/24", `rollout-x-${id}.jsonl`, [
      metaLine(id, cwd),
      userItem("<environment_context>noise</environment_context>"),
      userItem("first"),
      assistantItem("reply1"),
      userItem("second"),
      assistantItem("reply2"),
    ]);
    const r = readCodexRecentHistory(cwd, id, 2, home);
    expect(r.messages.length).toBe(2);
    expect(r.messages[r.messages.length - 1].text).toBe("reply2");
    expect(r.hasMore).toBe(true);
    // 2 user (env_context skipped) + 2 assistant = 4 real messages
    expect(r.totalCount).toBe(4);
  });

  it("keeps the real input when Codex stores it beside injected context parts", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/proj";
    const id = "id-multipart-user";
    writeRollout(home, "2026/06/24", `rollout-${id}.jsonl`, [
      metaLine(id, cwd),
      multipartUserItem([
        "<recommended_plugins>hidden</recommended_plugins>",
        "# AGENTS.md instructions for /tmp/proj\n<INSTRUCTIONS>hidden</INSTRUCTIONS>",
        "<environment_context><cwd>/tmp/proj</cwd></environment_context>",
        "真正的用户输入",
      ]),
      assistantItem("收到"),
    ]);

    expect(readCodexRecentHistory(cwd, id, 10, home).messages).toEqual([
      { role: "user", text: "真正的用户输入" },
      { role: "assistant", text: "收到" },
    ]);
    expect(
      parseCodexTranscriptLine(
        JSON.stringify(
          multipartUserItem(["<environment_context>hidden</environment_context>", "live prompt"]),
        ),
      ),
    ).toEqual([{ type: "user", text: "live prompt" }]);
  });

  it("hides Page context in history and live tails while preserving assistant text", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/proj";
    const id = "id-page-context";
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
    writeRollout(home, "2026/06/24", `rollout-${id}.jsonl`, [metaLine(id, cwd), ...items]);

    expect(readCodexRecentHistory(cwd, id, 10, home)).toEqual({
      messages: [
        { role: "user", text: "查看这段对话" },
        { role: "assistant", text: assistantText },
      ],
      hasMore: false,
      totalCount: 2,
      startIndex: 0,
    });
    expect(items.flatMap((item) => parseCodexTranscriptLine(JSON.stringify(item)))).toEqual([
      { type: "user", text: "查看这段对话" },
      { type: "assistant", text: assistantText },
    ]);
  });

  it("keeps user input beside repeated Page context in the same or separate parts", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/proj";
    const id = "id-page-context-prompt";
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
    writeRollout(home, "2026/06/24", `rollout-${id}.jsonl`, [metaLine(id, cwd), ...items]);

    expect(readCodexRecentHistory(cwd, id, 10, home).messages).toEqual([
      { role: "user", text: "为什么老是显示这个" },
      { role: "user", text: "保留真正的用户输入" },
    ]);
    expect(items.flatMap((item) => parseCodexTranscriptLine(JSON.stringify(item)))).toEqual([
      { type: "user", text: "为什么老是显示这个" },
      { type: "user", text: "保留真正的用户输入" },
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

  it("captures function_call and custom_tool_call as tool summaries", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/proj";
    const id = "id-tools";
    writeRollout(home, "2026/06/24", `rollout-${id}.jsonl`, [
      metaLine(id, cwd),
      userItem("do"),
      functionCall("exec_command", { cmd: "ls -la", workdir: "/tmp/proj" }),
      customToolCall("apply_patch", "*** Begin Patch\n*** Update File: /tmp/proj/a.txt"),
      assistantItem("done"),
    ]);
    const r = readCodexRecentHistory(cwd, id, 10, home);
    const tools = r.messages.flatMap((m) => m.tools ?? []);
    const names = tools.map((t) => t.name);
    expect(names).toContain("exec_command");
    expect(names).toContain("apply_patch");
    // function_call `arguments` (JSON string) is parsed into structured args;
    // custom_tool_call `input` (raw string) is preserved under {input}.
    expect(tools.find((t) => t.name === "exec_command")?.args).toEqual({
      cmd: "ls -la",
      workdir: "/tmp/proj",
    });
    expect(tools.find((t) => t.name === "apply_patch")?.args).toEqual({
      input: "*** Begin Patch\n*** Update File: /tmp/proj/a.txt",
    });
  });

  it("returns full long assistant text without the old 4000-character truncation", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/proj";
    const id = "id-long-assistant";
    const longReply = "codex长回复".repeat(700);
    writeRollout(home, "2026/06/24", `rollout-${id}.jsonl`, [
      metaLine(id, cwd),
      userItem("tell me everything"),
      assistantItem(longReply),
    ]);
    const a = readCodexRecentHistory(cwd, id, 10, home).messages.find(
      (m) => m.role === "assistant",
    );
    expect(a?.text).toBe(longReply);
    expect(a?.text.length).toBeGreaterThan(4000);
  });

  it("matches the rollout by threadId even across date dirs; ignores other cwds", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    const cwd = "/tmp/wanted";
    const id = "id-wanted";
    writeRollout(home, "2026/06/20", "rollout-other.jsonl", [
      metaLine("id-other", "/tmp/other"),
      userItem("nope"),
    ]);
    writeRollout(home, "2026/06/24", `rollout-${id}.jsonl`, [metaLine(id, cwd), userItem("yes")]);
    const r = readCodexRecentHistory(cwd, id, 10, home);
    expect(r.messages.map((m) => m.text)).toEqual(["yes"]);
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
      expect(readCodexRecentHistory(cwd, id, 10, home).messages.map((m) => m.text)).toEqual([
        newest,
      ]);
    }
  });

  it("returns empty when the thread is not found", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    expect(readCodexRecentHistory("/tmp/nope", "missing", 10, home).messages).toEqual([]);
  });

  it("returns empty when the sessions dir is absent", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    expect(readCodexRecentHistory("/tmp/p", "id", 10, home)).toEqual({
      messages: [],
      hasMore: false,
      totalCount: 0,
      startIndex: 0,
    });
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

  it("streams split UTF-8 and an unterminated final line, keeping the requested window", () => {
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
      const first = readCodexRecentHistory(cwd, id, 1, home, 1);
      expect(first.messages[0]?.text).toBe(text);
      const page = readCodexRecentHistory(cwd, id, 3, home, 24);
      expect(page.messages.map((m) => m.text)).toEqual(["row 20", "row 21", "row 22"]);
      expect([page.startIndex, page.totalCount, page.hasMore]).toEqual([21, 51, true]);
      expect(readCodexRecentHistory(cwd, id, 1, home).messages[0]?.text).toBe("row 49");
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
