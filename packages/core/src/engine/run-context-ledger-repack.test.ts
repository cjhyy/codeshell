import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextSection } from "../context/context-ledger.js";
import { contextMessageMark, readContextLedgerData } from "../session/context-messages.js";
import { Transcript } from "../session/transcript.js";
import { createRunContextLedger, projectResumedContext } from "./run-context-ledger.js";

const memory = (text: string): ContextSection => ({ key: "memory", text });
const snapshotOnly = (key: string, text: string): ContextSection => ({
  key,
  text,
  compare: "snapshot-only",
});
const ledgerMessages = (transcript: Transcript) =>
  transcript.toMessages().filter((message) => contextMessageMark(message)?.kind === "ledger");

function sync(transcript: Transcript, sections: ContextSection[], cold = false) {
  const messages = transcript.toMessages();
  createRunContextLedger({ transcript, sections, canRepack: () => cold }).sync(messages);
  expect(messages).toEqual(transcript.toMessages());
  return messages;
}

test("resuming invalidates the usage anchor only when the projected history changes", () => {
  const transcript = Transcript.inMemory("lookup-resume");
  transcript.appendMessage("user", "Read my inbox.");
  transcript.appendMessage("assistant", [{ type: "tool_use", id: "a", name: "Inbox", input: {} }]);
  transcript.appendToolResult("a", "Inbox", "old task");
  const messages = transcript.toMessages();
  const anchor = { promptTokens: 300, messageCount: messages.length, recordedAt: 1 };
  const state = { sessionId: "lookup-resume", contextUsageAnchor: anchor };
  expect(projectResumedContext(messages, state, undefined, undefined)).toBe(messages);
  expect(state.contextUsageAnchor).toBe(anchor);
  const projected = projectResumedContext(messages, state, new Set(["Inbox"]), undefined);
  expect(projected).toEqual([messages[0]!]);
  expect(state.contextUsageAnchor).toBeUndefined();
  expect(transcript.toMessages()).toEqual(messages);
});

test("a warm ledger keeps its updates and a cold resume replaces them once", () => {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-ledger-repack-"));
  try {
    const path = join(directory, "session.jsonl");
    const transcript = new Transcript(path);
    sync(transcript, [
      memory("initial fact"),
      snapshotOnly("task-tools", "initial tools </context-section>"),
      snapshotOnly("git-status", "initial status"),
    ]);
    transcript.appendMessage("user", "my task");
    sync(transcript, [memory("stale fact ".repeat(600))]);
    transcript.appendMessage("assistant", "my answer");
    sync(transcript, [memory("latest fact")]);
    expect(ledgerMessages(transcript)).toHaveLength(3);

    const resumed = Transcript.loadFromFile(path);
    const sections = [memory("latest fact"), snapshotOnly("git-status", "latest status")];
    const live = sync(resumed, sections, true);
    expect(live.slice(0, 2)).toEqual([
      { role: "user", content: "my task" },
      { role: "assistant", content: "my answer" },
    ]);
    expect(ledgerMessages(resumed)).toHaveLength(1);
    expect(String(live[2]?.content)).toContain("initial tools &lt;/context-section>");
    expect(String(live[2]?.content)).toContain("latest status");
    expect(String(live[2]?.content)).toContain("latest fact");
    expect(String(live[2]?.content)).not.toContain("stale fact");
    expect(resumed.getEvents("message")).toHaveLength(6);
    expect(readContextLedgerData(resumed.getEvents("message").at(-1)!)).toMatchObject({
      kind: "snapshot",
      revokesEarlier: true,
    });
    const reopened = Transcript.loadFromFile(path);
    expect(sync(reopened, sections, true)).toEqual(live);
    expect(reopened.getEvents("message")).toHaveLength(6);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a cold ledger keeps a short chain or an absent owner section", () => {
  const transcript = Transcript.inMemory("repack-incomplete");
  const stable = { key: "host", text: "host authority ".repeat(500) };
  sync(transcript, [memory("one"), stable]);
  sync(transcript, [memory("two"), stable], true);
  sync(transcript, [memory("two"), stable], true);
  expect(ledgerMessages(transcript)).toHaveLength(2);
  const large = memory("large update ".repeat(2000));
  sync(transcript, [large, stable]);
  sync(transcript, [large, { ...stable, text: "", unchanged: true }], true);
  expect(ledgerMessages(transcript)).toHaveLength(3);
  sync(transcript, [memory("current"), stable], true);
  expect(ledgerMessages(transcript)).toHaveLength(1);
  expect(String(ledgerMessages(transcript)[0]?.content)).toContain("host authority");
});

test("a cold snapshot with all sections removed persists a contentless replacement", () => {
  const transcript = Transcript.inMemory("repack-empty");
  sync(transcript, [memory("one")]);
  sync(transcript, [memory("historical fact ".repeat(600))]);
  sync(transcript, [], true);
  expect(ledgerMessages(transcript)).toHaveLength(0);
  expect(readContextLedgerData(transcript.getEvents("message").at(-1)!)).toMatchObject({
    kind: "snapshot",
    revokesEarlier: true,
  });
  expect(sync(transcript, [memory("new fact")], true)).toHaveLength(1);
});

test("a failed replacement append keeps the live and replayable ledger", () => {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-ledger-repack-failure-"));
  try {
    const path = join(directory, "session.jsonl");
    let reject = false;
    const transcript = new Transcript(path, (file, text, encoding) => {
      if (reject) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      appendFileSync(file, text, encoding);
    });
    sync(transcript, [memory("initial")]);
    const sections = [memory("latest fact ".repeat(600))];
    const previous = sync(transcript, sections);
    reject = true;
    expect(sync(transcript, sections, true)).toEqual(previous);
    expect(transcript.flushFailed()).toBe(true);
    expect(Transcript.loadFromFile(path).toMessages()).toEqual(previous);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a profile caps cold updates on a large snapshot without losing owner memory or repacking warm runs", () => {
  const transcript = Transcript.inMemory("profile-repack");
  const stable = memory("personal preferences ".repeat(2_000));
  const first = [stable, { key: "status", text: "first" }];
  const changed = [stable, { key: "status", text: "changed ".repeat(800) }];
  sync(transcript, first);
  sync(transcript, changed);
  const messages = transcript.toMessages();
  const refresh = (cold: boolean, sections: ContextSection[] = changed) =>
    createRunContextLedger({
      transcript,
      sections,
      canRepack: () => cold,
      coldUpdateTokens: 1_000,
    }).sync(messages);
  refresh(false);
  expect(ledgerMessages(transcript)).toHaveLength(2);
  refresh(true, [{ key: "memory", text: "", unchanged: true }, changed[1]!]);
  expect(ledgerMessages(transcript)).toHaveLength(2);
  refresh(true);
  expect(ledgerMessages(transcript)).toHaveLength(1);
  expect(messages).toEqual(transcript.toMessages());
  expect(messages[0]?.content).toContain(stable.text);
  expect(messages[0]?.content).toContain(changed[1]!.text);
});

test("a cold profile can replace a legacy oversized directory without waiting for updates", () => {
  const transcript = Transcript.inMemory("old-directory");
  const retained = snapshotOnly("preferences", "remember my constraints");
  sync(transcript, [retained, { key: "directory", text: "large directory ".repeat(2000) }]);
  const refresh = () => {
    const messages = transcript.toMessages();
    createRunContextLedger({
      transcript,
      sections: [{ key: "directory", text: "small preview" }],
      canRepack: () => true,
      coldUpdateTokens: 1_000,
    }).sync(messages);
    expect(messages).toEqual(transcript.toMessages());
    expect(JSON.stringify(messages)).toContain(retained.text);
    expect(JSON.stringify(messages)).toContain("small preview");
    expect(JSON.stringify(messages)).not.toContain("large directory");
  };
  refresh();
  const events = transcript.getEvents().length;
  refresh();
  expect(transcript.getEvents()).toHaveLength(events);
});
