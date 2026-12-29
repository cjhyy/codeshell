import { useMemo, useEffect, useReducer, useRef, useState } from "react";
import { AppState } from "react-native";
import type { MobileMessageDraft } from "./message-draft";
import { DraftKeeper, type SavedDrafts } from "./saved-drafts";
import { useScreenHold } from "./screen-hold";

/**
 * The drafts of one connected computer. `authority` is the identity the
 * computer confirmed for this phone; nothing is read or written without it.
 * `revoked` says that access ended, which drops the saved text.
 */
export function useMessageDrafts(
  store: SavedDrafts | undefined,
  origin: string,
  authority: string | undefined,
  revoked: boolean,
) {
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  const [, bump] = useReducer((revision: number) => revision + 1, 0);
  const [keeper] = useState(() => store && new DraftKeeper(store, drafts.current, bump));
  useEffect(() => {
    if (revoked) store?.forget(origin).catch(() => console.warn("[codeshell] drafts not cleared"));
    else if (authority) return keeper?.open(origin, authority);
  }, [store, keeper, origin, authority, revoked]);
  useEffect(() => {
    const attached = drafts.current;
    const listener = AppState.addEventListener("change", (state) => {
      if (state !== "active") keeper?.flush();
    });
    return () => {
      listener.remove();
      // Runs after the last write above.
      for (const draft of attached.values()) draft.dispose();
    };
  }, [keeper]);
  const refreshDraft = useMemo(
    () =>
      Object.assign(
        () => {
          bump();
          keeper?.changed();
        },
        keeper ? { persist: (draft: MobileMessageDraft) => keeper.persist(draft) } : {},
      ),
    [keeper],
  );
  // Progress redraws this screen, so it always knows whether an upload still moves.
  useScreenHold([...drafts.current.values()].some((draft) => draft.uploadMoving));
  return { drafts, refreshDraft };
}
