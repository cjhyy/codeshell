import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Transcript } from "./transcript.js";
import type { TranscriptEvent } from "../types.js";

let seq = 0;
function ev(type: TranscriptEvent["type"], data: Record<string, unknown>): TranscriptEvent {
  seq += 1;
  return { id: `e${seq}`, type, timestamp: seq, turnNumber: 0, data };
}

describe("Transcript range_archive", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cs-tr-arch-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(t: Transcript): void {
    t.appendMessage("user", "话题A第一句", { clientMessageId: "m1" });
    t.appendMessage("assistant", "回A1");
    t.appendMessage("user", "话题A第二句", { clientMessageId: "m2" });
    t.appendMessage("assistant", "回A2");
    t.appendMessage("user", "话题B第一句", { clientMessageId: "m3" });
    t.appendMessage("assistant", "回B1");
  }

  it("replaces the [from, to) span with the summary on replay", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "【归档】话题A的摘要",
      fromClientMessageId: "m1",
      toClientMessageId: "m3",
      segmentId: "seg-1",
    });

    const messages = t.toMessages();
    const texts = messages.map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("【归档】话题A的摘要");
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(false);
    expect(texts.some((x) => x.includes("回A2"))).toBe(false);
    // 区间是半开的：to 边界消息本身保留
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
    expect(messages).toHaveLength(3); // 摘要 + m3 + 回B1
  });

  it("an undefined fromClientMessageId archives from the beginning", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "【归档】开头到m3",
      toClientMessageId: "m3",
      segmentId: "seg-open",
    });
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("【归档】开头到m3");
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(false);
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(true);
  });

  it("keeps an unwritten range marker out of replay and the deduplication index", () => {
    const transcript = new Transcript(join(dir, "t.jsonl"), () => {
      throw Error("disk full");
    });
    expect(
      transcript.appendRangeArchive({
        summary: "old work",
        toClientMessageId: "m3",
        segmentId: "s",
      }),
    ).toBeUndefined();
    expect(transcript.getEvents("range_archive")).toEqual([]);
  });

  it("is idempotent on segmentId", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    const first = t.appendRangeArchive({
      summary: "s",
      toClientMessageId: "m3",
      segmentId: "seg-1",
    });
    const second = t.appendRangeArchive({
      summary: "s",
      toClientMessageId: "m3",
      segmentId: "seg-1",
    });
    expect(first).toBeDefined();
    expect(second).toBeUndefined();
    expect(t.getEvents("range_archive")).toHaveLength(1);
  });

  it("ignores a marker whose toClientMessageId is missing (fails open to full history)", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "坏标记",
      fromClientMessageId: "m1",
      toClientMessageId: "no-such-id",
      segmentId: "seg-bad",
    });
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(true);
    expect(texts.some((x) => x === "坏标记")).toBe(false);
  });

  it("ignores a marker whose from comes after to (fails open)", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "乱序标记",
      fromClientMessageId: "m2",
      toClientMessageId: "m1",
      segmentId: "seg-reversed",
    });
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("话题A第二句"))).toBe(true);
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
    expect(texts.some((x) => x === "乱序标记")).toBe(false);
  });

  it("ignores a degenerate marker where from === to", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "退化标记",
      fromClientMessageId: "m2",
      toClientMessageId: "m2",
      segmentId: "seg-degenerate",
    });
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("话题A第二句"))).toBe(true);
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
    expect(texts.some((x) => x === "退化标记")).toBe(false);
  });

  it("survives reload from disk", () => {
    const file = join(dir, "t.jsonl");
    const t = new Transcript(file);
    seed(t);
    t.appendRangeArchive({
      summary: "【归档】话题A的摘要",
      fromClientMessageId: "m1",
      toClientMessageId: "m3",
      segmentId: "seg-1",
    });
    const reloaded = Transcript.loadFromFile(file);
    const texts = reloaded
      .toMessages()
      .map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("【归档】话题A的摘要");
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(false);
  });

  it("adjacent spans: to of span A === from of span B", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendMessage("user", "话题C第一句", { clientMessageId: "m4" });
    t.appendRangeArchive({
      summary: "A段摘要",
      fromClientMessageId: "m1",
      toClientMessageId: "m3",
      segmentId: "seg-a",
    });
    t.appendRangeArchive({
      summary: "B段摘要",
      fromClientMessageId: "m3",
      toClientMessageId: "m4",
      segmentId: "seg-b",
    });
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("A段摘要");
    expect(texts[1]).toBe("B段摘要");
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(false);
    expect(texts.some((x) => x.includes("话题C第一句"))).toBe(true);
  });

  it("two from-less markers: the LAST one wins on replay", () => {
    // Competing from-less markers share the single opening-span slot;
    // replay uses the LAST one's summary and span. This is safe by
    // construction, not arbitrary: the engine resolves a from-less archival
    // window over the live replay, so the window that produced the later
    // marker began with the earlier marker's replayed summary message and
    // summarizeRange merge-fed that summary into the new one. At this layer
    // we just pin which marker wins; the earlier summary text is absent
    // here because in production it lives merged inside the later summary.
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "第一个开头摘要",
      toClientMessageId: "m2",
      segmentId: "seg-open-1",
    });
    t.appendRangeArchive({
      summary: "第二个开头摘要",
      toClientMessageId: "m3",
      segmentId: "seg-open-2",
    });
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("第二个开头摘要");
    expect(texts.some((x) => x.includes("第一个开头摘要"))).toBe(false);
    // The LAST marker's span applies: everything before m3 is dropped.
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(false);
    expect(texts.some((x) => x.includes("话题A第二句"))).toBe(false);
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
  });

  it("toMessagesWithIndex maps clientMessageIds to LIVE indices, skipping archived spans", () => {
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "【归档】话题A的摘要",
      fromClientMessageId: "m1",
      toClientMessageId: "m3",
      segmentId: "seg-1",
    });
    const { messages, liveIndexByClientMessageId } = t.toMessagesWithIndex();
    expect(messages).toHaveLength(3); // 摘要 + m3 + 回B1
    // The to-boundary message survives the span and sits right after the
    // replayed summary.
    expect(liveIndexByClientMessageId.get("m3")).toBe(1);
    // Messages dropped inside the archived span get NO index entry — they
    // are not in the live list.
    expect(liveIndexByClientMessageId.has("m1")).toBe(false);
    expect(liveIndexByClientMessageId.has("m2")).toBe(false);
  });

  it("a duplicate from message (e.g. torn JSONL reload) does not reopen the span and swallow the tail", () => {
    // Same clientMessageId ("m1") appears twice as a message event — this can
    // happen across a torn JSONL write or a double-writer race; appendMessage's
    // in-process dedup does not protect replay from events loaded off disk.
    const events: TranscriptEvent[] = [
      ev("message", { role: "user", content: "话题A第一句", clientMessageId: "m1" }),
      ev("message", { role: "assistant", content: "回A1" }),
      ev("range_archive", { summary: "摘要", fromClientMessageId: "m1", toClientMessageId: "m2" }),
      ev("message", { role: "user", content: "话题A第二句", clientMessageId: "m2" }),
      // Duplicate "m1" message event further down the transcript.
      ev("message", { role: "user", content: "话题A第一句(重复)", clientMessageId: "m1" }),
      ev("message", { role: "assistant", content: "回B1" }),
      ev("message", { role: "user", content: "话题C", clientMessageId: "m3" }),
    ];
    const t = Transcript.fromMemoryEvents("dup-from", events);
    const texts = t.toMessages().map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts.filter((x) => x === "摘要")).toHaveLength(1);
    expect(texts.some((x) => x.includes("话题A第一句(重复)"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
    expect(texts.some((x) => x.includes("话题C"))).toBe(true);
  });

  it("drops an orphaned tool_result whose tool_use fell inside an archived span", () => {
    // tool_use lives inside the archived span; its preferred (real) result
    // was written later and lands outside the span. Without the emitted-id
    // guard this would surface as a tool_result block with no matching
    // tool_use in the replayed messages — an invalid request to the provider.
    const events: TranscriptEvent[] = [
      ev("message", { role: "user", content: "话题A第一句", clientMessageId: "m1" }),
      ev("message", {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "Read", input: {} }],
      }),
      ev("tool_use", { toolName: "Read", toolCallId: "call-1", args: {} }),
      // Synthetic interrupted placeholder result, still inside the span.
      ev("tool_result", {
        toolCallId: "call-1",
        toolName: "unknown",
        error: "[Tool result missing due to interrupted session]",
      }),
      ev("range_archive", { summary: "摘要", fromClientMessageId: "m1", toClientMessageId: "m2" }),
      ev("message", { role: "user", content: "话题B", clientMessageId: "m2" }),
      // The real, preferred result arrives AFTER the span closes.
      ev("tool_result", { toolCallId: "call-1", toolName: "Read", result: "file contents" }),
      ev("message", { role: "assistant", content: "回B1" }),
    ];
    const t = Transcript.fromMemoryEvents("orphan-result", events);
    const messages = t.toMessages();
    const texts = messages.map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("摘要");
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      for (const block of m.content) {
        if (block.type === "tool_result") {
          expect(block.tool_use_id).not.toBe("call-1");
        }
      }
    }
    expect(texts.some((x) => x.includes("话题B"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
  });

  it("selectContextRange keeps raw messages in full and injects the archived summary as a system-reminder", () => {
    // selectContextRange backs the UI's "view this hand-picked range" path,
    // which is intentionally NOT the toMessages() rolling-merge replay: the
    // caller selected this exact span and expects to see everything in it,
    // even a span that also contains a range_archive marker left over from
    // an earlier auto-archive. The marker's summary should additionally be
    // surfaced as a system-reminder, but must not cause any message inside
    // the selection to be dropped.
    const t = new Transcript(join(dir, "t.jsonl"));
    seed(t);
    t.appendRangeArchive({
      summary: "【归档】话题A的摘要",
      fromClientMessageId: "m1",
      toClientMessageId: "m3",
      segmentId: "seg-1",
    });
    t.appendMessage("user", "话题C第一句", { clientMessageId: "m4" });

    const events = t.getEvents();
    const fromEventId = events[0]!.id; // 话题A第一句 (m1)
    const toEventId = events.at(-1)!.id; // 话题C第一句 (m4)

    const selected = Transcript.selectContextRange(events, { fromEventId, toEventId });
    const texts = selected.messages.map((m) => (typeof m.content === "string" ? m.content : ""));

    // Full retention: every raw message inside the selection survives,
    // including the ones that toMessages() would have replaced/dropped.
    expect(texts.some((x) => x.includes("话题A第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("回A1"))).toBe(true);
    expect(texts.some((x) => x.includes("话题A第二句"))).toBe(true);
    expect(texts.some((x) => x.includes("回A2"))).toBe(true);
    expect(texts.some((x) => x.includes("话题B第一句"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
    expect(texts.some((x) => x.includes("话题C第一句"))).toBe(true);

    // The archived summary is surfaced too, wrapped as a system-reminder
    // rather than replacing/hiding the messages it summarizes.
    const summaryMessage = selected.messages.find(
      (m) => typeof m.content === "string" && m.content.includes("【归档】话题A的摘要"),
    );
    expect(summaryMessage).toBeDefined();
    expect(summaryMessage!.content).toContain("<system-reminder>");
  });

  it("drops a complete tool_use/tool_result round that lies entirely inside a span", () => {
    const events: TranscriptEvent[] = [
      ev("message", { role: "user", content: "话题A第一句", clientMessageId: "m1" }),
      ev("message", {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-2", name: "Read", input: {} }],
      }),
      ev("tool_use", { toolName: "Read", toolCallId: "call-2", args: {} }),
      ev("tool_result", { toolCallId: "call-2", toolName: "Read", result: "irrelevant" }),
      ev("range_archive", { summary: "摘要", fromClientMessageId: "m1", toClientMessageId: "m2" }),
      ev("message", { role: "user", content: "话题B", clientMessageId: "m2" }),
      ev("message", { role: "assistant", content: "回B1" }),
    ];
    const t = Transcript.fromMemoryEvents("full-round-in-span", events);
    const messages = t.toMessages();
    const texts = messages.map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(texts[0]).toBe("摘要");
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      for (const block of m.content) {
        expect(block.type).not.toBe("tool_use");
        expect(block.type).not.toBe("tool_result");
      }
    }
    expect(texts.some((x) => x.includes("话题B"))).toBe(true);
    expect(texts.some((x) => x.includes("回B1"))).toBe(true);
  });

  it("loads only the live tail for a large transcript with a manual clear boundary", () => {
    const file = join(dir, "context-tail.jsonl");
    const full = new Transcript(file);
    full.appendMessage("user", "SECRET OLD TOPIC", { clientMessageId: "old" });
    full.appendMessage("assistant", `SECRET OLD REPLY ${"x".repeat(4_096)}`);
    full.appendTurnBoundary();
    full.appendMessage("user", "FRESH TOPIC", { clientMessageId: "fresh" });
    full.appendRangeArchive({
      summary: "The user explicitly cleared the previous conversation.",
      toClientMessageId: "fresh",
      segmentId: "manual-clear",
    });
    full.appendMessage("assistant", "FRESH REPLY");

    const active = Transcript.loadContextFromFile(file, 1_024);
    const activeEvents = active.getEvents();
    const texts = active.toMessages().map((message) => String(message.content));

    expect(activeEvents.length).toBeLessThan(full.eventCount);
    expect(texts.some((text) => text.includes("SECRET OLD TOPIC"))).toBe(false);
    expect(texts.some((text) => text.includes("SECRET OLD REPLY"))).toBe(false);
    expect(texts.some((text) => text.includes("explicitly cleared"))).toBe(true);
    expect(texts.some((text) => text.includes("FRESH TOPIC"))).toBe(true);
    expect(texts.some((text) => text.includes("FRESH REPLY"))).toBe(true);
    expect(active.turnNumber).toBe(full.turnNumber);
  });
});
