import { useEffect } from "react";
import { AppState, Platform } from "react-native";

const TAG = "codeshell-upload";

/** The part of expo-keep-awake used here. */
export interface KeepAwake {
  activateKeepAwakeAsync(tag: string): Promise<void>;
  deactivateKeepAwake(tag: string): Promise<void>;
}
const native = (): Promise<KeepAwake> => import("expo-keep-awake");

/**
 * Keeps the phone's screen from locking by itself while `moving` is set and the
 * app is in front. Loaded on first use; a failure only means that the screen
 * can lock.
 */
export function useScreenHold(moving: boolean, load = native): void {
  useEffect(() => {
    // A browser tab leaves the screen alone.
    if (!moving || Platform.OS === "web") return;
    let held = false;
    // In order: a release must never overtake the request it ends.
    let work: Promise<unknown> = Promise.resolve();
    const hold = (wanted: boolean) => {
      if (held === wanted) return;
      held = wanted;
      work = work
        .then(load)
        .then((screen) =>
          wanted ? screen.activateKeepAwakeAsync(TAG) : screen.deactivateKeepAwake(TAG),
        )
        .catch(() => console.warn("[codeshell] screen lock could not be changed"));
    };
    hold(AppState.currentState !== "background" && AppState.currentState !== "inactive");
    const listener = AppState.addEventListener("change", (state) => hold(state === "active"));
    return () => {
      listener.remove();
      hold(false);
    };
  }, [moving, load]);
}
