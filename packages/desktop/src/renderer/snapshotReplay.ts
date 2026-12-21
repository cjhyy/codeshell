import type { SessionSnapshot } from "../preload/types";
import {
  reduceTopLevelRunLifecycle,
  type TopLevelRunLifecycle,
} from "../shared/top-level-run-lifecycle";

/** Whether the retained snapshot ends inside an unfinished top-level turn. */
export function snapshotHasUnfinishedTopLevelTurn(snapshot: SessionSnapshot): boolean {
  if (typeof snapshot.topLevelRunning === "boolean") return snapshot.topLevelRunning;

  let state: TopLevelRunLifecycle = { running: false };
  for (const entry of snapshot.events) {
    state = reduceTopLevelRunLifecycle(state, entry.event);
  }
  return state.running;
}
