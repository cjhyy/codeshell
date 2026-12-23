import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { SETTLE_MS, TranscriptAnchor } from "../src/transcript-anchor";

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

/** Rows newest first; the title sits at the top of the row "turn". */
function list() {
  const rows = { newest: 300, turn: 100, older: 2000 };
  const state = { offset: 0, holding: false, moves: 0 };
  const position = () => rows.newest + rows.turn;
  const anchor = new TranscriptAnchor<string>({
    measure: (_target, done) =>
      done({ position: position(), limit: rows.newest + rows.turn + rows.older - 600 }),
    scrollTo(offset) {
      state.moves++;
      state.offset = offset;
      anchor.scrolled(offset);
    },
    holding: (active) => void (state.holding = active),
  });
  return { rows, state, anchor, screen: () => position() - state.offset };
}

test("the title is held through late and repeated layouts, then the list is free again", () => {
  const { rows, state, anchor, screen } = list();
  const title = screen();
  const settle = anchor.hold("title");
  rows.turn += 3000;
  // Without the hold this is the reported jump.
  expect(screen()).toBe(title + 3000);
  anchor.adjust();
  anchor.adjust();
  expect([screen(), state.moves]).toEqual([title, 1]);
  settle();
  rows.newest += 40;
  anchor.adjust();
  expect(screen()).toBe(title);
  jest.advanceTimersByTime(SETTLE_MS);
  expect(state.holding).toBe(false);
  const moves = state.moves;
  rows.newest += 40;
  anchor.adjust();
  expect(state.moves).toBe(moves);
});

test("following the live end resumes after a section closes there", () => {
  const { rows, state, anchor } = list();
  anchor.hold("title")();
  rows.turn -= 50;
  anchor.adjust();
  expect(state.offset).toBe(0);
  jest.advanceTimersByTime(SETTLE_MS);
  rows.newest += 500;
  anchor.adjust();
  expect(state.offset).toBe(0);
});

test("a place past the end of the list stops at the end", () => {
  const { rows, state, anchor } = list();
  anchor.scrolled((state.offset = 1500));
  anchor.hold("title");
  rows.older = 500;
  rows.newest += 1000;
  anchor.adjust();
  expect(state.offset).toBe(300 + 1000 + 100 + 500 - 600);
});

test("a newer press or the reader's own scroll ends an earlier hold for good", () => {
  const { rows, state, anchor, screen } = list();
  const first = anchor.hold("title");
  rows.turn += 500;
  anchor.adjust();
  anchor.hold("title");
  first();
  jest.advanceTimersByTime(SETTLE_MS * 2);
  expect(state.holding).toBe(true);
  const title = screen();
  rows.turn += 500;
  anchor.adjust();
  expect(screen()).toBe(title);
  anchor.release();
  const moves = state.moves;
  rows.turn += 500;
  anchor.adjust();
  expect(state.moves).toBe(moves);
});
