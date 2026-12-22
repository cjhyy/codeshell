import { test, expect, afterEach } from "bun:test";
import { act } from "react";
import { user, delta, tool } from "../../../../scripts/session-items-fixture";
import { mount, props, unmountAll } from "./SessionMessages.fixture";
afterEach(unmountAll);

type Box = { top: number; bottom: number };

/** The mini DOM has no layout: give the feed and its turn rows real geometry. */
function layout(
  f: Awaited<ReturnType<typeof mount>>,
  geometry: { scrollHeight: number; clientHeight: number; scrollTop: number; turn: Box },
) {
  const feed = f.find("data-session-feed")[0];
  const turns = f.find("data-turn-id");
  const box = (b: Box) => ({ ...b, left: 0, right: 0, width: 0, height: b.bottom - b.top });
  Object.assign(feed, {
    scrollHeight: geometry.scrollHeight,
    clientHeight: geometry.clientHeight,
    scrollTop: geometry.scrollTop,
    getBoundingClientRect: () => box({ top: 0, bottom: geometry.clientHeight }),
    querySelectorAll: () => turns,
  });
  for (const turn of turns)
    Object.assign(turn, {
      getBoundingClientRect: () => box(geometry.turn),
      dataset: { turnId: props(turn)["data-turn-id"] },
    });
  return feed;
}

const live = [user("review"), delta("start"), tool("t")];

test("a scroll while following never records a reading anchor, even before the next snap", async () => {
  const f = await mount(live);
  // The live turn grew after the last snap; the scroll event of that snap
  // reports the old position, 300px above the new bottom.
  const feed = layout(f, {
    scrollHeight: 3000,
    clientHeight: 600,
    scrollTop: 2100,
    turn: { top: -2000, bottom: 900 },
  });
  await act(async () => props(feed).onScroll());
  expect(f.client.current!.state.anchor).toBeUndefined();
});

test("a reader who scrolled up keeps the anchor that restores their place", async () => {
  const f = await mount(live);
  const feed = layout(f, {
    scrollHeight: 3000,
    clientHeight: 600,
    scrollTop: 900,
    turn: { top: -900, bottom: 2100 },
  });
  await act(async () => {
    feed.dispatchEvent({ type: "wheel", deltaY: -120 } as unknown as Event);
  });
  await act(async () => props(feed).onScroll());
  const turnId = props(f.find("data-turn-id")[0])["data-turn-id"];
  expect(turnId).toBeTruthy();
  expect(f.client.current!.state.anchor?.turnId).toBe(turnId);
});
