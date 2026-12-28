import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

type InputHistoryModule = typeof import("./input-history.js");

const tempHomes: string[] = [];

function newHome(): string {
  const home = mkdtempSync(join(process.env.CODE_SHELL_TEST_HOME!, "codeshell-history-home-"));
  tempHomes.push(home);
  return home;
}

async function loadInputHistory(home: string): Promise<InputHistoryModule> {
  const homedir = spyOn(os, "homedir").mockReturnValue(home);
  try {
    return (await import(`./input-history.ts?cachebust=${Math.random()}`)) as InputHistoryModule;
  } finally {
    homedir.mockRestore();
  }
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => process.nextTick(resolve));
}

afterEach(async () => {
  await nextTick();
  for (const home of tempHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("input history sensitive commands", () => {
  test("does not persist inline /login secrets", async () => {
    const home = newHome();
    const history = await loadInputHistory(home);

    history.initHistory("session-1", "/workspace");
    history.addToHistory("/login");
    history.addToHistory("/model gpt-5");
    expect(history.addToHistory("/login sk-test-secret")).toBeUndefined();
    history.flushHistorySync();
    history.removeLastFromHistory();

    const displays = history.getTimestampedHistory().map((entry) => entry.display);
    expect(displays).not.toContain("/login sk-test-secret");
    expect(displays).toContain("/login");
    expect(displays).toContain("/model gpt-5");

    const historyFile = join(home, ".code-shell", "history.jsonl");
    const onDisk = existsSync(historyFile) ? readFileSync(historyFile, "utf-8") : "";
    expect(onDisk).not.toContain("sk-test-secret");
  });
});

function homeWithPreviousSession(display: string): string {
  const home = newHome();
  mkdirSync(join(home, ".code-shell"));
  const entry = { display, timestamp: 1, project: "/workspace", sessionId: "previous" };
  writeFileSync(join(home, ".code-shell", "history.jsonl"), `${JSON.stringify(entry)}\n`);
  return home;
}

describe("input history navigation", () => {
  test("Down restores the original draft after undoing the newest flushed input", async () => {
    const history = await loadInputHistory(newHome());
    history.addToHistory("first");
    history.addToHistory("second");
    const interrupted = history.addToHistory("interrupted")!;
    history.flushHistorySync();
    const navigator = history.createHistoryNavigator();
    expect(navigator.up("draft")).toBe("interrupted");
    expect(navigator.up("interrupted")).toBe("second");

    history.removeFromHistory(interrupted);
    expect(history.searchHistory("interrupted")).toEqual([]);
    expect(navigator.down()).toBe("draft");
    expect(navigator.down()).toBeNull();
  });

  test("Up skips an undone pending input without moving past the current input", async () => {
    const history = await loadInputHistory(newHome());
    const one = history.addToHistory("one")!;
    history.addToHistory("two");
    history.addToHistory("three");
    const navigator = history.createHistoryNavigator();
    expect(navigator.up("draft")).toBe("three");
    expect(navigator.up("three")).toBe("two");

    history.removeFromHistory(one);
    expect(navigator.up("two")).toBeNull();
    expect(navigator.down()).toBe("three");
    expect(navigator.down()).toBe("draft");
    expect(navigator.down()).toBeNull();
  });

  test("undoing the current duplicate and its neighbor keeps both directions in order", async () => {
    const history = await loadInputHistory(newHome());
    const now = spyOn(Date, "now").mockReturnValue(42);
    try {
      history.addToHistory("repeat");
      history.addToHistory("middle");
      const current = history.addToHistory("repeat")!;
      const next = history.addToHistory("next")!;
      history.addToHistory("last");
      const older = history.createHistoryNavigator();
      const newer = history.createHistoryNavigator();
      for (const navigator of [older, newer]) {
        expect(navigator.up("draft")).toBe("last");
        expect(navigator.up("last")).toBe("next");
        expect(navigator.up("next")).toBe("repeat");
      }

      history.removeFromHistory(current);
      history.removeFromHistory(next);
      expect(older.up("repeat")).toBe("middle");
      expect(older.up("middle")).toBe("repeat");
      expect(older.up("repeat")).toBeNull();
      expect(newer.down()).toBe("last");
      expect(newer.down()).toBe("draft");
      expect(newer.down()).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  test("Up returns the current session's newest input before older sessions", async () => {
    const history = await loadInputHistory(homeWithPreviousSession("previous input"));
    history.initHistory("current", "/workspace");
    history.addToHistory("current input");

    const navigator = history.createHistoryNavigator();
    expect(navigator.up("")).toBe("current input");
    expect(navigator.up("")).toBe("previous input");
    expect(navigator.up("")).toBeNull();
    expect(navigator.down()).toBe("current input");
  });

  test("Up and Ctrl+R keep the other entry from the same millisecond", async () => {
    const home = homeWithPreviousSession("previous input");
    const history = await loadInputHistory(home);
    history.initHistory("current", "/workspace");
    const navigator = history.createHistoryNavigator();
    const now = spyOn(Date, "now").mockReturnValue(42);
    try {
      history.addToHistory("kept input");
      history.flushHistorySync();
      history.addToHistory("interrupted input");
      history.flushHistorySync();
    } finally {
      now.mockRestore();
    }
    navigator.refresh();

    history.removeLastFromHistory();

    expect(history.searchHistory("input")).toEqual([
      { display: "kept input", timestamp: 42 },
      { display: "previous input", timestamp: 1 },
    ]);
    expect(navigator.up("draft")).toBe("kept input");
    expect(navigator.up("draft")).toBe("previous input");
    expect(navigator.down()).toBe("kept input");
    expect(navigator.down()).toBe("draft");

    const restarted = await loadInputHistory(home);
    restarted.initHistory("new", "/workspace");
    expect(restarted.createHistoryNavigator().up("")).toBe("kept input");
    expect(restarted.getTimestampedHistory()).toEqual(history.getTimestampedHistory());
  });
});

describe("input history undo", () => {
  test("an interleaved writer survives a durable, id-only undo", async () => {
    const home = newHome();
    const file = join(home, ".code-shell", "history.jsonl");
    const first = await loadInputHistory(home);
    const second = await loadInputHistory(home);
    first.initHistory("one", "/workspace");
    second.initHistory("two", "/workspace");
    const id = first.addToHistory("interrupted");
    first.flushHistorySync();
    second.addToHistory("other session");
    second.flushHistorySync();
    const original = readFileSync(file, "utf8");
    first.removeLastFromHistory();
    first.removeLastFromHistory();

    const restarted = await loadInputHistory(home);
    restarted.initHistory("three", "/workspace");
    const navigator = restarted.createHistoryNavigator();
    expect(navigator.up("")).toBe("other session");
    expect(navigator.up("")).toBeNull();
    expect(restarted.searchHistory("interrupted")).toEqual([]);
    expect(restarted.getTimestampedHistory().map((e) => e.display)).toEqual(["other session"]);
    const [a, b] = original
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(id).toBeString();
    expect(a.id).toBe(id);
    expect(b.id).not.toBe(id);
    expect(readFileSync(file, "utf8")).toBe(original + JSON.stringify({ undo: id }) + "\n");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("targeted undo removes only the selected pending duplicate", async () => {
    const home = newHome();
    const history = await loadInputHistory(home);
    const first = history.addToHistory("same input")!;
    const second = history.addToHistory("same input");
    expect(first).not.toBe(second);
    history.removeFromHistory(first);
    history.removeFromHistory(first);
    history.flushHistorySync();
    const file = join(home, ".code-shell", "history.jsonl");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ id: second });
    expect(history.createHistoryNavigator().up("")).toBe("same input");
  });

  test("undo exposes the earlier duplicate, including an old record without an id", async () => {
    const home = homeWithPreviousSession("repeat");
    const file = join(home, ".code-shell", "history.jsonl");
    appendFileSync(file, 'broken\n{"display":"unrelated","timestamp":3,"project":"/elsewhere"}\n');
    const history = await loadInputHistory(home);
    history.initHistory("one", "/workspace");
    history.addToHistory("repeat");
    history.flushHistorySync();
    history.removeLastFromHistory();
    const restarted = await loadInputHistory(home);
    restarted.initHistory("two", "/workspace");
    for (const reader of [history, restarted]) {
      expect(reader.getTimestampedHistory()).toEqual([{ display: "repeat", timestamp: 1 }]);
      expect(reader.createHistoryNavigator().up("")).toBe("repeat");
    }
  });

  test("undoing the only pending entry lets the next input auto-flush", async () => {
    const home = newHome();
    const history = await loadInputHistory(home);
    history.addToHistory("removed before flush");
    history.removeLastFromHistory();
    await nextTick();
    expect(existsSync(join(home, ".code-shell", "history.jsonl"))).toBe(false);
    history.addToHistory("auto-flushed");
    await nextTick();
    const restarted = await loadInputHistory(home);
    expect(restarted.getTimestampedHistory().map((e) => e.display)).toEqual(["auto-flushed"]);
  });

  test("legacy text is a fallback only before a valid JSONL history has existed", async () => {
    const home = newHome();
    const dir = join(home, ".code-shell");
    mkdirSync(dir);
    writeFileSync(join(dir, "history"), "old text\n");
    writeFileSync(join(dir, "history.jsonl"), "broken\n");
    const history = await loadInputHistory(home);
    expect(history.createHistoryNavigator().up("")).toBe("old text");
    history.addToHistory("only JSON entry");
    history.flushHistorySync();
    history.removeLastFromHistory();
    const restarted = await loadInputHistory(home);
    expect(restarted.getTimestampedHistory()).toEqual([]);
    expect(restarted.createHistoryNavigator().up("")).toBeNull();
  });

  test("replays undo before trimming the history window", async () => {
    const home = newHome();
    const history = await loadInputHistory(home);
    for (let i = 0; i <= 500; i++) history.addToHistory(`item ${i}`);
    history.flushHistorySync();
    history.removeLastFromHistory();
    const restarted = await loadInputHistory(home);
    const entries = restarted.getTimestampedHistory();
    expect(entries).toHaveLength(500);
    expect(entries[0]?.display).toBe("item 499");
    expect(entries.at(-1)?.display).toBe("item 0");
  });

  test("a failed write leaves no orphan undo when the directory becomes writable", async () => {
    const home = newHome();
    const dir = join(home, ".code-shell");
    writeFileSync(dir, "blocked");
    const history = await loadInputHistory(home);
    history.addToHistory("in memory only");
    history.flushHistorySync();
    expect(history.createHistoryNavigator().up("")).toBe("in memory only");
    rmSync(dir);
    history.removeLastFromHistory();
    expect(history.getTimestampedHistory()).toEqual([]);
    expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
  });
});

test("configuration writes are neither saved nor recalled from older terminal history", async () => {
  const home = homeWithPreviousSession("/config set credentials.0.apiKey fixture-old");
  const history = await loadInputHistory(home);
  history.initHistory("session", "/workspace");
  for (const command of [
    "/config set credentials.0.apiKey fixture-new",
    '/config set credentials [{"apiKey":"fixture-new"}]',
    "/force /config set search.apiKey fixture-new",
    "/force /login fixture-new",
  ])
    expect(history.addToHistory(command)).toBeUndefined();
  expect(history.addToHistory("/config get output.format")).toBeDefined();
  history.flushHistorySync();
  expect(history.getTimestampedHistory().map((entry) => entry.display)).toEqual([
    "/config get output.format",
  ]);
  expect(readFileSync(join(home, ".code-shell/history.jsonl"), "utf8")).not.toContain(
    "fixture-new",
  );
});
