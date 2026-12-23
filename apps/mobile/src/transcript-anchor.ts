import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import type { FlatList, View } from "react-native";

/**
 * Keeps the title a reader pressed where it is on screen while the section
 * under it opens or closes.
 *
 * A transcript is an inverted list with one row per turn. The list measures
 * from its newest end, so a turn that grows or shrinks by a screenful moves
 * everything above the change, including the title that was pressed.
 * `maintainVisibleContentPosition` only knows whole rows and cannot help.
 */

/** Late layout of what was just opened (text, a block that draws in two passes). */
export const SETTLE_MS = 400;

type Place = {
  /** Distance of the pressed title from the newest end of the content. */
  position: number;
  /** The furthest the list can scroll with this layout. */
  limit: number;
};
export type AnchorView<T> = {
  /** Reads the current layout. Not affected by scrolling, so a late read is still right. */
  measure(target: T, done: (place: Place) => void): void;
  scrollTo(offset: number): void;
  /** The list must not correct positions itself while a title is held. */
  holding(active: boolean): void;
};

export class TranscriptAnchor<T> {
  private offset = 0;
  private held?: { target: T; above?: number; timer?: ReturnType<typeof setTimeout> };

  constructor(private readonly view: AnchorView<T>) {}

  scrolled(offset: number): void {
    this.offset = offset;
  }

  /** Call before anything changes. Returns what to call once the section is complete. */
  hold(target: T): () => void {
    this.release();
    const held: NonNullable<typeof this.held> = { target };
    this.held = held;
    this.view.holding(true);
    this.view.measure(target, ({ position }) => {
      held.above ??= position - this.offset;
    });
    return () => {
      if (this.held !== held) return;
      clearTimeout(held.timer);
      held.timer = setTimeout(() => {
        if (this.held === held) this.release();
      }, SETTLE_MS);
    };
  }

  /** Call after every layout. Works from the original place, so repeating it changes nothing. */
  adjust(): void {
    const held = this.held;
    if (!held) return;
    this.view.measure(held.target, ({ position, limit }) => {
      if (this.held !== held || held.above === undefined) return;
      const offset = Math.min(Math.max(position - held.above, 0), Math.max(limit, 0));
      if (Math.abs(offset - this.offset) < 0.5) return;
      this.offset = offset;
      this.view.scrollTo(offset);
    });
  }

  /** The reader moved the list, or it now shows something else. Their position wins. */
  release(): void {
    const held = this.held;
    if (!held) return;
    clearTimeout(held.timer);
    this.held = undefined;
    this.view.holding(false);
  }
}

type Native = ComponentRef<typeof View>;
type Target = { node: Native; row: Native };

/** Reads places from an inverted list. Its cells are flipped, plain layout is not. */
function measureTarget(
  list: FlatList<any> | null,
  viewport: number,
  { node, row }: Target,
  done: (place: Place) => void,
): void {
  const scroll = list?.getScrollResponder() as unknown as
    | { getInnerViewRef?(): Native | null }
    | undefined;
  const content = scroll?.getInnerViewRef?.();
  if (!content) return;
  content.measureLayout(content, (_x, _y, _width, total) =>
    row.measureLayout(content, (_rx, start, _rw, height) =>
      node.measureLayout(row, (_nx, top) =>
        done({ position: start + height - top, limit: total - viewport }),
      ),
    ),
  );
}

/** One per inverted transcript; `owner` is what it shows. */
export function useTranscriptAnchor(list: { current: FlatList<any> | null }, owner: string) {
  const [holding, setHolding] = useState(false);
  const viewport = useRef(0);
  const anchor = useMemo(
    () =>
      new TranscriptAnchor<Target>({
        measure: (target, done) => measureTarget(list.current, viewport.current, target, done),
        scrollTo: (offset) => list.current?.scrollToOffset({ offset, animated: false }),
        holding: setHolding,
      }),
    [list],
  );
  useEffect(() => () => anchor.release(), [anchor, owner]);
  return {
    anchor,
    holding,
    onLayout: useCallback((event: { nativeEvent: { layout: { height: number } } }) => {
      viewport.current = event.nativeEvent.layout.height;
    }, []),
  };
}

type RowAnchor = { anchor: TranscriptAnchor<Target>; row: { current: Native | null } };
/** The turn a section belongs to. Absent outside an inverted transcript: nothing is held. */
export const RowAnchorContext = createContext<RowAnchor | undefined>(undefined);

/**
 * For a component with a section that opens and closes. Put `ref` on the part
 * that must not move and wrap the change in `hold`; a returned promise keeps
 * the place until what it loads has been drawn.
 */
export function useHeldSection(own?: RowAnchor) {
  const parent = useContext(RowAnchorContext);
  const context = own ?? parent;
  const ref = useRef<any>(null);
  useLayoutEffect(() => context?.anchor.adjust());
  const hold = (change: () => unknown, node: Native | null = ref.current) => {
    const row = context?.row.current;
    const settle = node && row ? context.anchor.hold({ node, row }) : undefined;
    const work = change();
    if (!settle) return;
    if (work instanceof Promise) void work.then(settle, settle);
    else settle();
  };
  return { ref, hold };
}
