import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_MIMI_CHAT_VIEW,
  MIMI_CHAT_DIR_NAME,
  applyMimiChatLines,
  mergeMimiChatPage,
  mimiChatRows,
  type MimiChatEntryInput,
  type MimiChatLine,
} from "@cjhyy/code-shell-pet/browser";
import { MimiChatLog } from "./mimi-chat-log";

const SESSION = "pet-test-session";
let root: string;
let clock: number;

function log(options: { indexWindowBytes?: number; readChunkBytes?: number } = {}) {
  return new MimiChatLog({ sessionsRootDir: root, now: () => ++clock, ...options });
}

function row(id: string, extra: Partial<MimiChatEntryInput> = {}): MimiChatEntryInput {
  return { id, who: "mimi", kind: "text", text: `text of ${id}`, ...extra };
}

function file(): string {
  return join(root, MIMI_CHAT_DIR_NAME, `${SESSION}.jsonl`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mimi-chat-log-"));
  clock = 1_000;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("MimiChatLog", () => {
  test("stays out of her Session's directory until the worker creates it", async () => {
    await log().append(SESSION, [row("a")]);
    // Core resumes a Session whose directory exists. A row written before her
    // first turn (a fresh install, a replaced Session) must not create it.
    expect(existsSync(join(root, SESSION))).toBe(false);
    expect((await log().read(SESSION)).entries.map((entry) => entry.id)).toEqual(["a"]);
  });

  test("adds rows in order, once per id, and stamps their time", async () => {
    const chat = log();
    const first = await chat.append(SESSION, [row("a"), row("b", { at: 7 }), row("a")]);
    expect(first.map((line) => [line.seq, line.op === "add" && line.entry.id])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(first[0]!.op === "add" && first[0]!.entry.at).toBe(1_001);
    expect(first[1]!.op === "add" && first[1]!.entry.at).toBe(7);
    expect(await chat.append(SESSION, [row("b"), { id: "", who: "mimi" }])).toEqual([]);
    expect(await log().append(SESSION, [row("a"), row("c")])).toHaveLength(1);
    const page = await chat.read(SESSION);
    expect(page.entries.map((entry) => [entry.id, entry.seq])).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
    expect(page.hasMore).toBe(false);
  });

  test("patches only known rows; null removes a field", async () => {
    const chat = log();
    await chat.append(SESSION, [row("you-1", { who: "you", input: "queued" })]);
    expect(await chat.update(SESSION, "missing", { text: "x" })).toEqual([]);
    expect(await chat.update(SESSION, "you-1", { nothing: true })).toEqual([]);
    const lines = await chat.update(SESSION, "you-1", { input: null });
    expect(lines).toEqual([{ seq: 2, op: "set", id: "you-1", at: clock, patch: { input: null } }]);
    const [entry] = (await chat.read(SESSION)).entries;
    expect(entry).toMatchObject({ id: "you-1", seq: 1, rev: 2 });
    expect("input" in entry!).toBe(false);
  });

  test("updates a delivery by its key and keeps a sent message sent", async () => {
    const chat = log();
    await chat.append(SESSION, [
      row("reply", { delivery: { channel: "wechat", state: "sending", key: "k1" } }),
    ]);
    expect(await chat.delivery(SESSION, "unknown", { state: "sent" })).toEqual([]);
    await chat.delivery(SESSION, "k1", { state: "waiting", reason: "stale_context" });
    expect((await chat.read(SESSION)).entries[0]!.delivery).toEqual({
      channel: "wechat",
      key: "k1",
      state: "waiting",
      reason: "stale_context",
    });
    await chat.delivery(SESSION, "k1", { state: "sent", sentAt: 99 });
    expect(await chat.delivery(SESSION, "k1", { state: "failed", reason: "expired" })).toEqual([]);
    expect(await chat.update(SESSION, "reply", { delivery: null })).toEqual([]);
    const reloaded = log();
    expect(await reloaded.delivery(SESSION, "k1", { state: "failed" })).toEqual([]);
    expect((await reloaded.read(SESSION)).entries[0]!.delivery).toEqual({
      channel: "wechat",
      key: "k1",
      state: "sent",
      sentAt: 99,
    });
  });

  test("pages from the newest rows back, applying patches written much later", async () => {
    const chat = log({ readChunkBytes: 97 });
    for (let index = 0; index < 10; index += 1) {
      await chat.append(SESSION, [row(`r${index}`, { text: `第 ${index} 条：带中文的消息` })]);
    }
    await chat.update(SESSION, "r1", { text: "改过了", edited: true });
    const newest = await chat.read(SESSION, { limit: 4 });
    expect(newest.entries.map((entry) => entry.id)).toEqual(["r6", "r7", "r8", "r9"]);
    expect(newest.hasMore).toBe(true);
    const middle = await chat.read(SESSION, { limit: 4, beforeSeq: newest.entries[0]!.seq });
    expect(middle.entries.map((entry) => entry.id)).toEqual(["r2", "r3", "r4", "r5"]);
    expect(middle.hasMore).toBe(true);
    const oldest = await chat.read(SESSION, { limit: 4, beforeSeq: middle.entries[0]!.seq });
    expect(oldest.entries.map((entry) => [entry.id, entry.text, entry.edited])).toEqual([
      ["r0", "第 0 条：带中文的消息", undefined],
      ["r1", "改过了", true],
    ]);
    expect(oldest.hasMore).toBe(false);
  });

  test("survives a torn last line and continues the sequence after a restart", async () => {
    await log().append(SESSION, [row("a"), row("b")]);
    appendFileSync(file(), '{"seq":3,"op":"add","entry":{"id":"torn"');
    const restarted = log();
    const [line] = await restarted.append(SESSION, [row("c")]);
    expect(line!.seq).toBe(3);
    const stored = readFileSync(file(), "utf8").split("\n").filter(Boolean);
    expect(stored).toHaveLength(4);
    expect((await restarted.read(SESSION)).entries.map((entry) => entry.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  test("remembers the last seq from a small tail window", async () => {
    const chat = log();
    for (let index = 0; index < 20; index += 1) await chat.append(SESSION, [row(`r${index}`)]);
    const [line] = await log({ indexWindowBytes: 200 }).append(SESSION, [row("next")]);
    expect(line!.seq).toBe(21);
  });

  test("serializes concurrent writers", async () => {
    const chat = log();
    await Promise.all(
      Array.from({ length: 25 }, (_, index) => chat.append(SESSION, [row(`r${index}`)])),
    );
    const seqs = (await chat.read(SESSION, { limit: 200 })).entries.map((entry) => entry.seq);
    expect(seqs).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
  });

  test("refuses a Session id that could leave the sessions folder", async () => {
    await expect(log().append("../escape", [row("a")])).rejects.toThrow("Invalid Mimi Session id");
    await expect(log().read("a/b")).rejects.toThrow("Invalid Mimi Session id");
  });

  test("reads nothing from a Session without a chat yet", async () => {
    mkdirSync(join(root, SESSION), { recursive: true });
    writeFileSync(join(root, SESSION, "transcript.jsonl"), "{}\n");
    expect(await log().read(SESSION)).toEqual({
      petSessionId: SESSION,
      entries: [],
      hasMore: false,
    });
  });

  test("an empty chat opens with its first rows, once, for a reader or the first write", async () => {
    const asked: string[] = [];
    const note = row("divider:history", { who: "system", kind: "divider" });
    const seeded = (first: MimiChatEntryInput[]) =>
      new MimiChatLog({
        sessionsRootDir: root,
        now: () => ++clock,
        firstRows: async (petSessionId) => {
          asked.push(petSessionId);
          return first;
        },
      });

    // A reader of the empty chat gets the note, and it is on disk.
    const chat = seeded([note]);
    expect((await chat.read(SESSION)).entries.map((entry) => entry.id)).toEqual([
      "divider:history",
    ]);
    const lines = await chat.append(SESSION, [row("you-1", { who: "you" })]);
    expect(lines.map((line) => line.seq)).toEqual([2]);
    expect((await seeded([note]).read(SESSION)).entries.map((entry) => entry.id)).toEqual([
      "divider:history",
      "you-1",
    ]);
    expect(asked).toEqual([SESSION]);

    // The first write carries the note in the same append, so its readers get both.
    const other = "pet-other";
    const first = await seeded([note]).append(other, [row("you-2", { who: "you" })]);
    expect(first.map((line) => (line.op === "add" ? line.entry.id : line.id))).toEqual([
      "divider:history",
      "you-2",
    ]);

    // Nothing to say first: the chat stays empty and is not asked again.
    asked.length = 0;
    const quiet = seeded([]);
    expect((await quiet.read("pet-new")).entries).toEqual([]);
    await quiet.read("pet-new");
    await quiet.append("pet-new", [row("you-3", { who: "you" })]);
    expect(asked).toEqual(["pet-new"]);
    expect((await quiet.read("pet-new")).entries.map((entry) => entry.id)).toEqual(["you-3"]);
  });

  test("what readers see live is exactly what they read after a reload", async () => {
    const chat = log();
    const pushed: MimiChatLine[] = [];
    const write = async (lines: Promise<MimiChatLine[]>) => pushed.push(...(await lines));
    await write(chat.append(SESSION, [row("you-1", { who: "you", from: "wechat" })]));
    await write(chat.append(SESSION, [row("you-2", { who: "you", input: "queued" })]));
    await write(
      chat.append(SESSION, [
        row("progress:you-1:0", { kind: "progress", answers: "you-1" }),
        row("reply:you-1", {
          answers: "you-1",
          delivery: { channel: "wechat", state: "sending", key: "key-1" },
        }),
        row("work:launch-1", {
          kind: "work",
          answers: "you-1",
          work: { sessionId: "s1", title: "Fixture analysis" },
        }),
      ]),
    );
    await write(chat.update(SESSION, "you-2", { input: null }));
    await write(chat.delivery(SESSION, "key-1", { state: "waiting", reason: "stale_context" }));
    await write(chat.append(SESSION, [row("reply:you-2", { answers: "you-2" })]));
    // A later message opens a new segment: its divider is written after it.
    await write(chat.append(SESSION, [row("you-3", { who: "you", from: "desktop" })]));
    await write(
      chat.append(SESSION, [
        row("divider:seg-2", { who: "system", kind: "divider", before: "you-3" }),
      ]),
    );
    await write(chat.append(SESSION, [row("reply:you-3", { answers: "you-3" })]));
    await write(chat.delivery(SESSION, "key-1", { state: "sent", sentAt: 5 }));

    // A window that subscribed first and read its page while writes went on.
    const raced = mergeMimiChatPage(
      applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, pushed.slice(4)),
      await chat.read(SESSION, { limit: 3 }),
    );
    const live = applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, pushed);
    let reloaded = mergeMimiChatPage(EMPTY_MIMI_CHAT_VIEW, await log().read(SESSION, { limit: 3 }));
    while (reloaded.hasMore) {
      reloaded = mergeMimiChatPage(
        reloaded,
        await log().read(SESSION, { limit: 3, beforeSeq: reloaded.oldestSeq }),
      );
    }
    expect(mimiChatRows(live)).toEqual(mimiChatRows(reloaded));
    // Rows keep the order they were written: a message queued during a turn
    // sits above that turn's reply, as in any chat; a divider sits before its row.
    expect(mimiChatRows(live).map((entry) => entry.id)).toEqual([
      "you-1",
      "you-2",
      "progress:you-1:0",
      "reply:you-1",
      "work:launch-1",
      "reply:you-2",
      "divider:seg-2",
      "you-3",
      "reply:you-3",
    ]);
    expect(live.entries.get("reply:you-1")?.delivery).toEqual({
      channel: "wechat",
      key: "key-1",
      state: "sent",
      sentAt: 5,
    });
    expect(mimiChatRows(raced).slice(-3)).toEqual(mimiChatRows(live).slice(-3));
  });
});
