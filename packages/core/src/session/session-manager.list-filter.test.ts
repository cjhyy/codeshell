import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSessionEntries, SessionManager } from "./session-manager.js";
import { readTranscriptLastMessage } from "./session-list.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("session workspace, archive and parent filters apply before the requested limit", () => {
  const root = mkdtempSync(join(tmpdir(), "cs-session-list-filter-"));
  roots.push(root);
  const manager = new SessionManager(join(root, "sessions"));
  const wanted = manager.create(join(root, "workspace"), "model", "provider");
  utimesSync(join(root, "sessions", wanted.state.sessionId, "transcript.jsonl"), 1000, 1000);
  for (let index = 0; index < 24; index++) {
    const other = manager.create(join(root, "elsewhere"), "model", "provider");
    utimesSync(
      join(root, "sessions", other.state.sessionId, "transcript.jsonl"),
      2000 + index,
      2000 + index,
    );
  }
  const archived = manager.create(wanted.state.cwd, "model", "provider");
  manager.setSessionArchived(archived.state.sessionId, 123);
  const child = manager.create(wanted.state.cwd, "model", "provider");
  manager.updateSessionState(child.state.sessionId, { parentSessionId: wanted.state.sessionId });
  expect(
    manager
      .list(1, { cwd: wanted.state.cwd, archived: false, rootsOnly: true })
      .map((item) => item.sessionId),
  ).toEqual([wanted.state.sessionId]);
  expect(
    manager.list(1, { cwd: wanted.state.cwd, archived: true }).map((item) => item.sessionId),
  ).toEqual([archived.state.sessionId]);
});

test("stable activity cursor does not repeat tied sessions and supports host title filters", () => {
  const root = mkdtempSync(join(tmpdir(), "cs-session-list-cursor-"));
  roots.push(root);
  const manager = new SessionManager(join(root, "sessions"));
  for (let index = 0; index < 4; index++) {
    const { state } = manager.create(join(root, "workspace"), "model", "provider");
    manager.updateSessionState(state.sessionId, { title: index < 3 ? "match" : "hidden" });
    utimesSync(join(root, "sessions", state.sessionId, "transcript.jsonl"), 2000, 2000);
  }
  const filter = (state: { title?: string }) => state.title === "match";
  const first = manager.list(2, { filter });
  const last = first.at(-1)!;
  const second = manager.list(2, {
    filter,
    before: { lastActiveAt: last.lastActiveAt, sessionId: last.sessionId },
  });
  expect(first).toHaveLength(2);
  expect(second).toHaveLength(1);
  expect(new Set([...first, ...second].map((entry) => entry.sessionId)).size).toBe(3);
});

test("deep pages read only remaining candidates while preserving workspace and visibility filters", () => {
  const root = mkdtempSync(join(tmpdir(), "cs-session-list-deep-page-"));
  roots.push(root);
  const cwd = join(root, "workspace");
  const candidates = Array.from({ length: 1_000 }, (_, index) => ({
    dir: `session-${String(index).padStart(4, "0")}`,
    lastActiveAt: 2_000,
    transcriptExists: false,
  }));
  const reads: string[] = [];
  const page = listSessionEntries(
    root,
    2,
    {
      cwd,
      archived: false,
      rootsOnly: true,
      before: { lastActiveAt: 2_000, sessionId: "session-0899" },
      filter: (entry) => entry.title === "match",
    },
    {
      candidates: () => candidates,
      readState: (sessionId) => {
        reads.push(sessionId);
        const index = Number(sessionId.slice(-4));
        if (index === 903) return "invalid state";
        return JSON.stringify({
          sessionId,
          cwd: index === 900 ? join(root, "other-workspace") : cwd,
          ...(index === 901 ? { archivedAt: 1 } : {}),
          ...(index === 902 ? { parentSessionId: "parent" } : {}),
          title: index === 904 ? "hidden" : "match",
        });
      },
    },
  );
  expect(page.map((entry) => entry.sessionId)).toEqual(["session-0905", "session-0906"]);
  expect(reads).toEqual(candidates.slice(900, 907).map((candidate) => candidate.dir));
});

test("listing rejects linked, oversized and mismatched session metadata before returning private previews", () => {
  const root = mkdtempSync(join(tmpdir(), "cs-session-list-unsafe-"));
  roots.push(root);
  const manager = new SessionManager(join(root, "sessions"));
  const safe = manager.create(join(root, "workspace"), "model", "provider");
  const linked = manager.create(safe.state.cwd, "model", "provider");
  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, '{"type":"message","data":{"role":"user","content":"private preview"}}\n');
  const linkedTranscript = join(root, "sessions", linked.state.sessionId, "transcript.jsonl");
  rmSync(linkedTranscript);
  symlinkSync(outside, linkedTranscript);
  const oversized = manager.create(safe.state.cwd, "model", "provider");
  writeFileSync(
    join(root, "sessions", oversized.state.sessionId, "state.json"),
    JSON.stringify({ ...oversized.state, title: "x".repeat(1024 * 1024) }),
  );
  const mismatched = manager.create(safe.state.cwd, "model", "provider");
  writeFileSync(
    join(root, "sessions", mismatched.state.sessionId, "state.json"),
    JSON.stringify({ ...mismatched.state, sessionId: safe.state.sessionId }),
  );
  const linkedState = manager.create(safe.state.cwd, "model", "provider");
  const stateFile = join(root, "sessions", linkedState.state.sessionId, "state.json");
  rmSync(stateFile);
  symlinkSync(join(root, "sessions", safe.state.sessionId, "state.json"), stateFile);
  expect(manager.list(20).map((entry) => entry.sessionId)).toEqual([safe.state.sessionId]);
  expect(readFileSync(outside, "utf8")).toContain("private preview");
});

test("raw preview line breaks survive for host attachment projection and optional tail scans stay bounded", () => {
  const root = mkdtempSync(join(tmpdir(), "cs-session-list-preview-"));
  roots.push(root);
  const manager = new SessionManager(join(root, "sessions"));
  const { state, transcript } = manager.create(join(root, "workspace"), "model", "provider");
  const wrapper =
    '<attached-file path="report.txt">\nabsolutePath: /private/report.txt\norigin: upload\n</attached-file>\nVisible request';
  transcript.append("message", { role: "user", content: wrapper });
  expect(manager.list(1)[0]?.preview).toBe(wrapper);
  expect(manager.list(1, { includePreview: false })[0]).toMatchObject({
    sessionId: state.sessionId,
    cwd: state.cwd,
    preview: undefined,
  });
  transcript.append("message", { role: "assistant", content: "x".repeat(3 * 1024 * 1024) });
  expect(manager.list(1)[0]?.preview).toBeUndefined();
  expect(manager.list(1)[0]?.sessionId).toBe(state.sessionId);
});

test("last-message preview reads only the tail and skips context, injected and tool-only rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "cs-session-last-message-"));
  roots.push(root);
  const manager = new SessionManager(join(root, "sessions"));
  const { state, transcript } = manager.create(join(root, "workspace"), "model", "provider");
  const file = join(root, "sessions", state.sessionId, "transcript.jsonl");
  expect(await readTranscriptLastMessage(file)).toBeUndefined();
  transcript.append("message", { role: "user", content: "  first\n\n  question  " });
  expect(await readTranscriptLastMessage(file)).toEqual({ role: "user", text: "first question" });
  transcript.append("message", {
    role: "assistant",
    content: [
      { type: "text", text: "Done." },
      { type: "tool_use", id: "t", name: "Read", input: {} },
    ],
  });
  transcript.append("message", { role: "assistant", content: [{ type: "tool_use", id: "u" }] });
  transcript.append("message", { role: "user", content: "reminder", injected: true });
  transcript.append("message", { role: "user", content: "ledger", contextLedger: { v: 1 } });
  expect(await readTranscriptLastMessage(file)).toEqual({ role: "assistant", text: "Done." });
  transcript.append("message", { role: "user", content: "raw", displayText: "shown" });
  expect(await readTranscriptLastMessage(file)).toEqual({ role: "user", text: "shown" });
  expect(await readTranscriptLastMessage(file, { userText: () => "projected 文本" })).toEqual({
    role: "user",
    text: "projected 文本",
  });
  transcript.append("message", { role: "assistant", content: "长".repeat(300) });
  const capped = await readTranscriptLastMessage(file, { maxChars: 10 });
  expect(Array.from(capped!.text)).toHaveLength(10);
  expect(capped!.text.endsWith("…")).toBe(true);
  // A huge trailing row past the scan bound yields no preview instead of a full read.
  transcript.append("tool_result", { output: "x".repeat(300 * 1024) });
  expect(await readTranscriptLastMessage(file)).toBeUndefined();
  expect(
    await readTranscriptLastMessage(join(root, "missing", "transcript.jsonl")),
  ).toBeUndefined();
});
