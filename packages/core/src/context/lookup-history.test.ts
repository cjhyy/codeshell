import { expect, test } from "bun:test";
import { Transcript } from "../session/transcript.js";
import { SessionContextNotes } from "./notes.js";
import { projectLookupHistory, restoreLookupHistory } from "./lookup-history.js";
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
