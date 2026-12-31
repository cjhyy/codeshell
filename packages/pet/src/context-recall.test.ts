import { describe, expect, test } from "bun:test";
import {
  MEMORY_INDEX_LIMIT,
  PetMemoryIndexSnapshot,
  parsePetMemoryQuery,
  petMemoryIndex,
  queryPetMemories,
  recallPetContext,
  selectPetMemories,
  type PetRecallMemory,
} from "./context-recall.js";

const fact = (id: string, text: string, updatedAt: number): PetRecallMemory => ({
  id,
  text,
  source: "user",
  updatedAt,
});

describe("goal-relevant Mimi memory selection", () => {
  test("recalls an old relevant fact beyond the recent window and retains recent fallback", () => {
    const entries = Array.from({ length: 40 }, (_, i) =>
      fact(`mem-${i}`, `色彩偏好 ${i}`, 100 + i),
    );
    entries.push(fact("mem-old", "Archive exports must use the original invoice checksum.", 1));
    const before = structuredClone(entries);
    const result = selectPetMemories(entries, { message: "Verify invoice exports checksum" });
    expect(result.memories[0]?.id).toBe("mem-old");
    expect(result.memories.some((entry) => entry.id === "mem-39")).toBe(true);
    expect(result.memoryWindow).toMatchObject({
      totalCount: 41,
      visibleCount: 24,
      matchedCount: 1,
      truncated: true,
      selection: "goal-relevance",
    });
    expect(entries).toEqual(before);
  });

  test("uses grounded Chinese objectives for short follow-ups without hiding other-source facts", () => {
    const entries = [
      fact("old", "招聘简历需要保留原始指标和来源", 1),
      fact("new", "偏好深色主题", 100),
    ];
    entries[0]!.originRef = { id: "origin-other", kind: "desktop", channel: "mimi" };
    const result = selectPetMemories(
      entries,
      {
        message: "继续",
        groundedObjectives: ["核查招聘简历的来源指标"],
        originRef: { id: "origin-current", kind: "im-gateway", channel: "wechat" },
      },
      { maxEntries: 1, recentCount: 0 },
    );
    expect(result.memories.map((entry) => entry.id)).toEqual(["old"]);
    expect(result.memories[0]?.text).toBe(entries[0]?.text);
  });

  test("task associations add recall relevance without treating near-identical facts as equivalent", () => {
    const entries = [
      fact("negative", "Do not publish version 12", 2),
      fact("positive", "Publish version 13", 1),
    ];
    entries[1]!.taskIds = ["task-original"];
    const result = selectPetMemories(
      entries,
      { message: "继续", taskIds: ["task-original"] },
      { maxEntries: 1, recentCount: 0 },
    );
    expect(result.memories).toEqual([entries[1]!]);
    expect(entries).toHaveLength(2);
  });

  test("enforces serialized character and item budgets, skips oversized facts without shortening them", () => {
    const entries = [
      fact("huge", "invoice ".repeat(300), 100),
      fact("small", "invoice original checksum", 1),
    ];
    const result = selectPetMemories(
      entries,
      { message: "invoice" },
      { maxChars: 250, maxEntries: 2 },
    );
    expect(result.memories.map((entry) => entry.id)).toEqual(["small"]);
    expect(JSON.stringify(result.memories).length).toBeLessThanOrEqual(250);
    expect(result.memoryWindow.truncated).toBe(true);
    expect(selectPetMemories(entries, { message: "invoice" }, { maxEntries: 0 }).memories).toEqual(
      [],
    );
  });

  test("ties are stable regardless of input iteration order", () => {
    const entries = [fact("a", "Release checksum", 1), fact("b", "Release checksum", 1)];
    expect(selectPetMemories(entries, { message: "release" })).toEqual(
      selectPetMemories([...entries].reverse(), { message: "release" }),
    );
  });
});

describe("Mimi's directory and on-demand memory reads", () => {
  const auto = Array.from({ length: 198 }, (_, i) => ({
    ...fact("hidden-" + i, "普通记录 " + i + " 🌱".repeat(35), i + 2),
    source: "auto" as const,
    taskIds: ["private-task"],
    segmentId: "private-segment",
  }));
  const entries = [
    ...auto,
    { ...fact("hidden-mimi", "称呼我松果", 1), source: "mimi" as const },
    fact("hidden-user", "回答要简洁", 0),
  ];
  test("a hot directory keeps its order and total through edits, extraction and additions", () => {
    const cache = new PetMemoryIndexSnapshot();
    const read = (library: PetRecallMemory[], now: number, message = "你好", scope = "session") =>
      recallPetContext(
        library,
        { message, memoryMode: "index", memoryIndexScope: scope },
        cache,
        now,
      );
    const first = read(entries, 0);
    const newest = fact("new", "请叫我橙子", 500);
    const changed = { ...auto[0]!, text: "长安图书馆约定三点集合", updatedAt: 501 };
    const next = [changed, newest, ...entries.slice(1)];
    expect(read(next, 290_000)).toEqual({ ...first, matchedMemories: [newest.text] });
    expect(read(next, 580_000, "长安图书馆约定")).toEqual({
      ...first,
      matchedMemories: [changed.text, newest.text],
    });
    const afterDelete = next.filter((e) => e !== changed && e !== newest);
    expect(read(afterDelete, 590_000)).toEqual(first);
    expect(read(next, 890_000)).toEqual({ memoryIndex: petMemoryIndex(next) });
    expect(read(entries, 890_001, "", "new-session")).toEqual(first);
    expect(read(next, 1)).toEqual({ memoryIndex: petMemoryIndex(next) });
  });

  test("revoke visible rows without promoting other rows, even for a hot empty snapshot", () => {
    const cache = new PetMemoryIndexSnapshot();
    const read = (library: PetRecallMemory[], memoryMode: "index" | "omit" = "index") =>
      recallPetContext(library, { message: "", memoryMode, memoryIndexScope: "owner" }, cache, 1);
    const original = fact("name", "旧称呼", 1);
    const other = fact("language", "英语", 2);
    expect(read([other, original])).toEqual({
      memoryIndex: { total: 2, entries: ["英语", "旧称呼"] },
    });
    const replacement = fact("name", "新称呼", 3);
    expect(read([replacement, other], "omit")).toEqual({ memoryIndex: { total: 0, entries: [] } });
    expect(read([replacement, other])).toEqual({
      memoryIndex: { total: 2, entries: ["英语"] },
      matchedMemories: ["新称呼"],
    });
    expect(read([])).toEqual({ memoryIndex: { total: 2, entries: [] } });
    expect(read([fact("more", "新偏好", 4)])).toEqual({
      memoryIndex: { total: 2, entries: [] },
      matchedMemories: ["新偏好"],
    });
  });

  test("the longer window slides on use while edits and deletes still apply immediately", () => {
    const cache = new PetMemoryIndexSnapshot();
    const options = {
      message: "",
      memoryMode: "index" as const,
      memoryIndexScope: "native",
      memoryIndexIdleMs: 1_800_000,
    };
    const old = fact("name", "旧称呼", 1);
    const next = fact("name", "新称呼", 2);
    const extra = { ...fact("new", "新提取", 3), source: "auto" as const };
    const first = recallPetContext([old], options, cache, 0);
    expect(recallPetContext([old, extra], options, cache, 310_000)).toEqual(first);
    const revoked = { memoryIndex: { total: 1, entries: [] } };
    expect(recallPetContext([next, extra], options, cache, 2_109_999)).toEqual({
      ...revoked,
      matchedMemories: [next.text],
    });
    expect(recallPetContext([extra], options, cache, 2_110_000)).toEqual(revoked);
    expect(recallPetContext([extra], options, cache, 3_910_000)).toEqual({
      memoryIndex: petMemoryIndex([extra]),
    });
  });

  test("missing and invalid windows fall back to five minutes of inactivity", () => {
    for (const memoryIndexIdleMs of [undefined, 0, NaN, 300_000, Infinity, 3_600_000]) {
      const cache = new PetMemoryIndexSnapshot();
      const options = {
        message: "",
        memoryMode: "index" as const,
        memoryIndexScope: "s",
        memoryIndexIdleMs,
      };
      const first = recallPetContext([], options, cache, 0);
      expect(recallPetContext(auto, options, cache, 299_999)).toEqual(first);
      expect(recallPetContext(auto, options, cache, 599_999)).toEqual({
        memoryIndex: petMemoryIndex(auto),
      });
    }
  });

  test("a cold empty index is still a snapshot and cannot leak across modes", () => {
    const cache = new PetMemoryIndexSnapshot();
    const options = { message: "", memoryMode: "index" as const, memoryIndexScope: "native" };
    const empty = { total: 0, entries: [] };
    expect(recallPetContext([], options, cache, 1)).toEqual({ memoryIndex: empty });
    const entry = fact("name", "叫我林林", 2);
    expect(recallPetContext([entry], options, cache, 2)).toEqual({
      memoryIndex: empty,
      matchedMemories: [entry.text],
    });
    expect(recallPetContext([entry], { ...options, memoryMode: "omit" }, cache, 3)).toEqual({
      memoryIndex: empty,
    });
    expect(recallPetContext([entry], { message: "" }, cache, 4)).toHaveProperty("memories");
    expect(
      recallPetContext([entry], { ...options, memoryIndexScope: "after-clear" }, cache, 5),
    ).toEqual({ memoryIndex: { total: 1, entries: [entry.text] } });
  });

  test("prefs first, budget after escaping, no task metadata, independent of history", () => {
    const index = petMemoryIndex(entries);
    expect(index.total).toBe(200);
    expect(index.entries.slice(0, 2)).toEqual(["回答要简洁", "称呼我松果"]);
    expect(JSON.stringify(index).length).toBeLessThanOrEqual(MEMORY_INDEX_LIMIT);
    expect(JSON.stringify(index)).not.toContain("private");
    expect(JSON.stringify(index)).not.toContain("hidden");
    expect(petMemoryIndex([...entries].reverse())).toEqual(index);
    expect(
      recallPetContext(entries, {
        message: "不同问题",
        memoryMode: "index",
        groundedObjectives: ["往事"],
        taskIds: ["private-task"],
      }),
    ).toEqual({ memoryIndex: index });
    expect(
      JSON.stringify(recallPetContext(entries, { message: "", memoryMode: "omit" })),
    ).not.toContain("松果");
    expect(recallPetContext(entries, { message: "松果" })).toHaveProperty("memories");
    expect(petMemoryIndex([fact("x", "<".repeat(2000), 9)]).entries).toEqual([]);
  });

  test("only explicit strong matches can supplement the index and they stay bounded", () => {
    const library = [
      ...entries.slice(4),
      ...Array.from({ length: 4 }, (_, i) => ({
        ...fact("old-" + i, "雾灯读书会约在门口 " + i, -i),
        source: "auto" as const,
      })),
    ];
    const read = (message: string) =>
      recallPetContext(library, {
        message,
        memoryMode: "index",
        groundedObjectives: ["雾灯读书会约在门口"],
      });
    const expected = petMemoryIndex(library);
    expect(read("雾灯在哪里")).toEqual({ memoryIndex: expected });
    expect(read("继续")).toEqual({ memoryIndex: expected });
    expect(read("雾灯读书会几点见")).toEqual({
      memoryIndex: expected,
      matchedMemories: library
        .slice(-4)
        .map((row) => row.text)
        .filter((text) => !expected.entries.includes(text))
        .slice(0, 2),
    });
    expect(read("回答要简洁")).toEqual({ memoryIndex: expected });
  });

  test("all pages remain reachable, deep exact matches and long originals survive", () => {
    const text = "前".repeat(1800) + "雾灯读书会地址";
    const library = [...entries.slice(1), fact("oldest", text, -1)];
    const page = queryPetMemories(library, { query: "雾灯读书会" });
    expect(page.matches).toEqual([fact("oldest", text, -1)]);
    expect(queryPetMemories(library, { query: "无关事情" }).matches).toEqual([]);
    expect(queryPetMemories(library, { offset: 196 }).matches.at(-1)?.text).toBe(text);
    const first = queryPetMemories(library, {});
    expect(first.nextOffset).toBe(4);
    expect(first.matches[0]).not.toHaveProperty("taskIds");
    expect(queryPetMemories(library, { offset: first.nextOffset }).matches[0]?.id).not.toBe(
      first.matches[0]?.id,
    );
    for (const invalid of [
      { query: "" },
      { extra: true },
      { offset: 1.5 },
      { offset: -1 },
      { offset: 200 },
      { query: "a".repeat(121) },
      { __signal: "fake" },
    ]) {
      expect(parsePetMemoryQuery(invalid)).toBeUndefined();
    }
  });
});
