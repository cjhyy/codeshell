import { expect, test } from "bun:test";
import {
  isScrolledUp,
  newestFirst,
  SCROLLED_UP_OFFSET,
  visibleContentPosition,
} from "../src/inverted-chat-scroll";

test("rows are newest first so the inverted list opens at the live tail", () => {
  const items = Object.freeze(["oldest", "middle", "newest"]);
  expect(newestFirst(items)).toEqual(["newest", "middle", "oldest"]);
  // The source (React state) is never reordered in place.
  expect(items).toEqual(["oldest", "middle", "newest"]);
  expect(newestFirst([])).toEqual([]);
});

test("a long history puts the latest messages in the first rendered batch", () => {
  const items = Array.from({ length: 150 }, (_, index) => ({ id: `m${index}` }));
  const firstBatch = newestFirst(items).slice(0, 10);
  expect(firstBatch[0]!.id).toBe("m149");
  expect(firstBatch.at(-1)!.id).toBe("m140");
});

test("the visible position is only held while the reader has scrolled up", () => {
  expect(isScrolledUp(0)).toBe(false);
  expect(isScrolledUp(SCROLLED_UP_OFFSET)).toBe(false);
  expect(isScrolledUp(SCROLLED_UP_OFFSET + 1)).toBe(true);
  // At the newest end new rows at index 0 must not anchor the view to old rows.
  expect(visibleContentPosition(false)).toBeUndefined();
  expect(visibleContentPosition(true)).toEqual({ minIndexForVisible: 0 });
});
