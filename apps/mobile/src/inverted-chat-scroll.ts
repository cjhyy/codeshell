import { useCallback, useMemo, useRef, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent, ScrollViewProps } from "react-native";

/** Offset (from the newest message) past which the reader counts as scrolled up. */
export const SCROLLED_UP_OFFSET = 80;

/**
 * Rows for an inverted transcript: newest first, so index 0 / offset 0 is the
 * live tail and the first rendered batch is the latest messages.
 */
export function newestFirst<T>(items: readonly T[]): T[] {
  const rows = new Array<T>(items.length);
  for (let index = 0; index < items.length; index++) rows[index] = items[items.length - 1 - index]!;
  return rows;
}

/** In an inverted list the scroll offset is measured from the newest row. */
export function isScrolledUp(offsetFromNewest: number): boolean {
  return offsetFromNewest > SCROLLED_UP_OFFSET;
}

/**
 * Holding the visible rows in place is only wanted while the reader has
 * scrolled away from the newest end. Always on, a refresh that inserts newer
 * rows at index 0 anchors the view to an old row and leaves it mid-history.
 */
export function visibleContentPosition(
  scrolledUp: boolean,
): ScrollViewProps["maintainVisibleContentPosition"] {
  return scrolledUp ? { minIndexForVisible: 0 } : undefined;
}

/**
 * Rows drawn in the first pass. FlatList's default (10, then batches every
 * 50ms) leaves short tool rows filling part of the screen, then the rest pops
 * in; this covers a full phone screen in one pass.
 */
export const FIRST_PAINT_ROWS = 40;

/**
 * Props that make a loaded transcript appear in one piece: the list remounts
 * when loading finishes, so its first render already holds the loaded rows and
 * draws a full screen of them, instead of growing from an empty mount.
 */
export function transcriptPaint(owner: string, loading: boolean) {
  return {
    key: `${owner}:${loading ? "loading" : "ready"}`,
    initialNumToRender: FIRST_PAINT_ROWS,
    maxToRenderPerBatch: FIRST_PAINT_ROWS,
  } as const;
}

/** Scroll state for an inverted transcript (index 0 = newest, offset 0 = live tail). */
export function useInvertedChatScroll() {
  const [scrolledUp, setScrolledUp] = useState(false);
  const up = useRef(false);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = isScrolledUp(event.nativeEvent.contentOffset.y);
    if (next === up.current) return;
    up.current = next;
    setScrolledUp(next);
  }, []);
  const maintainVisibleContentPosition = useMemo(
    () => visibleContentPosition(scrolledUp),
    [scrolledUp],
  );
  const reset = useCallback(() => {
    up.current = false;
    setScrolledUp(false);
  }, []);
  return { scrolledUp, onScroll, maintainVisibleContentPosition, reset };
}
