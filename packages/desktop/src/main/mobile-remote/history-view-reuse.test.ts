import { expect, test } from "bun:test";
import type { MobileHistoryItem, MobileOutputSnapshot } from "@cjhyy/code-shell-core";
import {
  historyPageStart,
  listJsonBytes,
  rekeyHistoryDetails,
  sameHistorySnapshot,
} from "./history-view-reuse.js";

/** The original page() loop: drop the oldest item and re-serialize the whole page. */
function legacyPageStart(
  items: readonly object[],
  end: number,
  maxItems: number,
  limit: number,
  envelope: (start: number) => object,
) {
  let start = Math.max(0, end - maxItems);
  const page = () => ({ ...envelope(start), items: items.slice(start, end) });
  let bytes = Buffer.byteLength(JSON.stringify(page()));
  while (bytes > limit && start < end) {
    start++;
    bytes = Buffer.byteLength(JSON.stringify(page()));
  }
  return { start, bytes };
}

function seeded(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

test("per-item byte accounting picks the same page boundaries as re-serializing each page", () => {
  const random = seeded(7);
  const items = Array.from({ length: 400 }, (_, index) => ({
    kind: index % 3 ? "assistant" : "tool",
    id: `item-${index}`,
    // ASCII, CJK and astral text so UTF-8 lengths differ from string lengths.
    text: ["a", "汉", "🙂"][index % 3]!.repeat(Math.floor(random() * 6000)),
  }));
  const sizes = items.map((item) => Buffer.byteLength(JSON.stringify(item)));
  const envelope = (start: number) => ({
    status: "ok",
    viewId: "view",
    state: { run: "idle", goal: "目标" },
    totalItems: items.length,
    start,
    end: 0,
    ...(start ? { before: `token-${start}` } : {}),
  });
  const envelopeBytes = (start: number) =>
    Buffer.byteLength(JSON.stringify({ ...envelope(start), items: [] }));
  let compared = 0;
  for (const limit of [200, 4_000, 20_000, 60_000, 400_000, 2_000_000])
    for (const end of [0, 1, 2, 79, 80, 81, 200, 399, 400])
      for (const maxItems of [1, 80]) {
        expect(historyPageStart(sizes, end, maxItems, limit, envelopeBytes)).toEqual(
          legacyPageStart(items, end, maxItems, limit, envelope),
        );
        compared++;
      }
  expect(compared).toBe(108);
});

test("list byte accounting equals the serialized list and reuses unchanged item sizes", () => {
  const cache = new WeakMap<object, number>();
  const first = { id: "a", text: "汉字🙂" };
  const second = { id: "b", text: "plain" };
  const chat = { run: "idle", items: [first, second], goal: "x" };
  expect(
    Buffer.byteLength(JSON.stringify({ ...chat, items: [] })) + listJsonBytes(chat.items, cache),
  ).toBe(Buffer.byteLength(JSON.stringify(chat)));
  expect(listJsonBytes([], cache)).toBe(0);
  // A replaced item is a new object and is measured again; the old one stays cached.
  const replaced = { ...second, text: "much longer replacement text" };
  expect(listJsonBytes([first, replaced], cache)).toBe(
    Buffer.byteLength(JSON.stringify([first, replaced])) - 2,
  );
});

const snapshot: MobileOutputSnapshot = {
  epoch: "epoch",
  nextSeq: 9,
  outputCursor: "cursor",
  unpaired: false,
  inputIds: ["input"],
  incarnation: "incarnation",
  journalIdentity: "journal",
};

test("only an identical frozen snapshot with a captured cursor is reusable", () => {
  expect(sameHistorySnapshot({ ...snapshot }, snapshot)).toBe(true);
  expect(sameHistorySnapshot(undefined, snapshot)).toBe(false);
  for (const change of [
    { epoch: "other" },
    { nextSeq: 10 },
    { outputCursor: "later" },
    { inputIds: ["input", "new"] },
    { incarnation: "other" },
    { journalIdentity: "rewritten" },
    { historicalGap: true as const },
    { unpaired: true },
    { outputCursor: undefined },
  ])
    expect(sameHistorySnapshot({ ...snapshot, ...change }, snapshot)).toBe(false);
  // A rebuild without a captured cursor reads to the journal end, so never reuse it.
  const open = { ...snapshot, outputCursor: undefined };
  expect(sameHistorySnapshot(open, open)).toBe(false);
});

test("a reused projection gets fresh detail references over the same bodies", () => {
  const body = Buffer.from("detail");
  const shared = "r".repeat(32);
  const items = [
    { kind: "tool", id: "tool", detailRef: "t".repeat(32) },
    {
      kind: "assistant",
      id: "answer",
      text: "…",
      reasoning: "…",
      textDetailRef: shared,
      reasoningDetailRef: shared,
    },
    { kind: "system", id: "plain", text: "no refs" },
  ] as unknown as MobileHistoryItem[];
  const details = new Map([
    ["t".repeat(32), body],
    [shared, body],
  ]);
  const next = rekeyHistoryDetails(items, details);
  const [tool, answer, plain] = next.items as unknown as Record<string, string>[];
  expect(tool!.detailRef).not.toBe("t".repeat(32));
  expect(answer!.textDetailRef).toBe(answer!.reasoningDetailRef);
  expect(answer!.textDetailRef).not.toBe(shared);
  expect(next.details.get(tool!.detailRef!)).toBe(body);
  expect(next.details.has(shared)).toBe(false);
  expect(plain).toBe(items[2] as unknown as Record<string, string>);
  // Same length references keep every precomputed item size valid.
  expect(next.items.map((item) => JSON.stringify(item).length)).toEqual(
    items.map((item) => JSON.stringify(item).length),
  );
  expect(() =>
    rekeyHistoryDetails(
      [{ kind: "tool", id: "x", detailRef: "missing" }] as unknown as MobileHistoryItem[],
      new Map(),
    ),
  ).toThrow();
});
