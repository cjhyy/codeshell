import { expect, test } from "bun:test";
import { Transcript } from "../session/transcript.js";
import { SessionContextNotes } from "./notes.js";
import {
  projectLookupHistory,
  restoreLookupHistory,
  withoutExpiredLookups,
} from "./lookup-history.js";
import { ContextManager } from "./manager.js";
import type { Message } from "../types.js";

const lookups = new Set(["Catalog"]);
function setup() {
  const log = Transcript.inMemory("lookup");
  const append = (id: string, text: string, name = "Catalog", error?: string) => {
    log.appendMessage("assistant", [{ type: "tool_use", id, name, input: { id } }]);
    log.appendToolUse(name, id, { id });
    return log.appendToolResult(id, name, text, error);
  };
  const project = (messages: Message[], start = messages.at(-1)) =>
    projectLookupHistory(messages, start, lookups, log.getEvents("tool_result"));
  return { log, append, project };
}

test("only backed lookup outputs shrink, with stable references and complete original history", () => {
  const { log, append, project } = setup();
  log.appendMessage("user", "Keep my project private.");
  const body = "a".repeat(11_999) + "📦" + "\n".repeat(12_000) + "very last record";
  const old = append("old", body);
  append("small", "important");
  append("operation", "prior-receipt ".repeat(200));
  append("write", "modified ".repeat(600), "Write");
  append("failure", "", "Catalog", "error ".repeat(500));
  for (let i = 0; i < 3; i++) {
    log.appendMessage("user", "follow up " + i);
    append("latest-" + i, "fresh status ".repeat(1000));
  }
  log.appendMessage("user", "Now find the last record.");
  const full = log.toMessages();
  const original = structuredClone(full);
  const thin = project(full);
  expect(thin.length).toBe(full.length);
  expect(thin.filter((message, i) => message !== full[i])).toHaveLength(1);
  expect(full).toEqual(original);
  expect(restoreLookupHistory(thin)).toEqual(full);
  expect(JSON.stringify(thin)).toContain("event_id=" + old.id);
  expect(JSON.stringify(thin)).not.toContain("very last record");
  const notes = new SessionContextNotes(log);
  let offset: number | undefined = 0;
  let text = "";
  while (offset !== undefined) {
    const page = notes.read(old.id, offset)!;
    expect(page.untrusted).toBe(true);
    expect(page.text.length).toBeGreaterThan(0);
    expect(JSON.stringify(page).length).toBeLessThan(32_000);
    text += page.text;
    offset = page.nextOffset;
  }
  expect(text).toEqual(body);
  expect(notes.search("very last record")[0]?.eventId).toBe(old.id);
  expect(notes.read(old.id, -1)).toBeUndefined();
  expect(notes.read(old.id, body.length)).toBeUndefined();
  expect(project(full, full[0])).toBe(full);
  expect(project(full, { role: "user", content: "missing" })).toBe(full);
});

test("an incomplete batch, missing source, ambiguity, redaction or absent allowlist leaves history intact", () => {
  const { log, append, project } = setup();
  const text = "old lookup ".repeat(2500);
  append("a", text);
  for (let i = 0; i < 4; i++) log.appendMessage("user", "user " + i);
  const full = log.toMessages();
  expect(projectLookupHistory(full, full.at(-1), lookups, [])).toBe(full);
  expect(projectLookupHistory(full, full.at(-1), new Set(), log.getEvents())).toBe(full);
  const events = log.getEvents("tool_result");
  expect(projectLookupHistory(full, full.at(-1), lookups, [...events, ...events])).toBe(full);
  const blocks = full[1]!.content;
  if (typeof blocks === "string") throw Error("missing result");
  blocks[0]!.content = "x".repeat(text.length);
  expect(project(full)).toBe(full);
  blocks[0]!.content = text;
  expect(project(full)).not.toBe(full);
  const narrow = setup();
  narrow.append("short", "x".repeat(6000));
  for (let i = 0; i < 4; i++) narrow.log.appendMessage("user", "user " + i);
  const short = narrow.log.toMessages();
  expect(narrow.project(short)).toBe(short);
});

test("a later working note cannot freeze model-only references into a new checkpoint", () => {
  const { log, append, project } = setup();
  const notes = new SessionContextNotes(log);
  log.appendMessage("user", "first " + "previous ".repeat(6000));
  notes.markModelBoundary();
  notes.save("A decision made before the lookup.");
  log.appendMessage("user", "Find an old task");
  const body = "answer ".repeat(4000);
  append("lookup", body);
  for (let i = 0; i < 4; i++) log.appendMessage("user", "user " + i);
  const thin = project(log.toMessages());
  expect(JSON.stringify(thin)).not.toContain(body);
  notes.requestRollover();
  expect(JSON.stringify(notes.applyRollover(thin))).toContain(body);
  expect(JSON.stringify(log.toMessages())).not.toContain("event_id=");
});

test("expire lookup pairs by dispatch, preserving mixed batches and later reused ids", () => {
  const full: Message[] = [
    { role: "user", content: "Please keep Catalog in my notes." },
    {
      role: "assistant",
      content: [
        { type: "reasoning", reasoningContent: "expired-only" },
        { type: "tool_use", name: "Catalog", id: "shared", input: {} },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "shared", content: "old" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Working on it" },
        { type: "tool_use", id: "other", name: "CallTool", input: { name: "Catalog" } },
        { type: "tool_use", id: "shared", name: "Write", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "shared", content: "receipt" },
        { type: "tool_result", tool_use_id: "other", content: "old error", is_error: true },
        { type: "text", text: "My follow-up" },
      ],
    },
  ];
  const snapshot = structuredClone(full);
  expect(withoutExpiredLookups(full)).toBe(full);
  const view = withoutExpiredLookups(full, lookups);
  expect(view).toEqual([
    full[0],
    {
      role: "assistant",
      content: [
        { type: "text", text: "Working on it" },
        { type: "tool_use", id: "shared", name: "Write", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "shared", content: "receipt" },
        { type: "text", text: "My follow-up" },
      ],
    },
  ]);
  expect(full).toEqual(snapshot);
  expect(withoutExpiredLookups(view, lookups)).toBe(view);
});

test("a notes rollover keeps fresh reads and cannot resurrect stale results", () => {
  const { log, append } = setup();
  log.appendMessage("user", "old conversation ".repeat(2000));
  const writer = new SessionContextNotes(log);
  writer.markModelBoundary();
  writer.save("Remember this decision");
  const old = append("prior", "expired snapshot");
  const input = log.appendMessage("user", "check progress", { clientMessageId: "today" });
  const notes = new SessionContextNotes(log, lookups, input.id);
  const view = withoutExpiredLookups(log.toMessages(), lookups);
  append("current", "fresh snapshot");
  notes.requestRollover();
  const moved = notes.applyRollover([...view, ...log.toMessages().slice(-2)])!;
  expect(JSON.stringify(moved)).toContain("Remember this decision");
  expect(JSON.stringify(moved)).toContain("fresh snapshot");
  expect(JSON.stringify(moved)).not.toContain("expired snapshot");
  expect(notes.read(old.id)?.text).toBe("expired snapshot");
  const { messages, liveIndexByClientMessageId } = log.toMessagesWithIndex();
  expect(messages[liveIndexByClientMessageId.get("today")!]?.content).toBe("check progress");
  const next = withoutExpiredLookups(messages, lookups);
  expect(JSON.stringify(next)).not.toContain("snapshot");
  expect(JSON.stringify(next)).toContain("Remember this decision");
});

test("archive summary excludes expired reads without moving either range boundary", async () => {
  const { log, append } = setup();
  log.appendMessage("user", "before window");
  log.appendMessage("user", "keep this instruction");
  append("prior", "expired snapshot");
  log.appendMessage("assistant", "remember this decision");
  log.appendMessage("user", "after window");
  const full = log.toMessages();
  const manager = new ContextManager({ maxTokens: 100_000 });
  let sent = "";
  manager.setSummarizeFn(async (prompt) => {
    sent = prompt;
    return "summarized ".repeat(10);
  });
  const archived = await manager.summarizeRange(
    full,
    { start: 1, end: full.length - 1 },
    { runScopedLookupTools: lookups },
  );
  expect(sent).toContain("keep this instruction");
  expect(sent).toContain("remember this decision");
  expect(sent).not.toContain("expired snapshot");
  expect(sent).not.toContain("Catalog");
  expect(archived).toHaveLength(3);
  expect(archived[0]).toBe(full[0]);
  expect(archived.at(-1)).toBe(full.at(-1));
});
