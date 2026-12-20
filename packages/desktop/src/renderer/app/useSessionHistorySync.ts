import { workbenchDirectory } from "../workbenchDirectory";
import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  bucketKey,
  clearPanelState,
  deleteSessionLocal,
  NO_REPO_KEY,
  type SessionIndex,
} from "../transcripts";
import { forgetExternalRuntimeSession } from "../externalRuntimeRun";
import { forgetSessionTerminals } from "../panels/terminalLifecycle";
import type { MainChatAction, MainChatLocalMap } from "./mainChatLocal";
import type { QueuedInputState } from "../queuedInput";
import type { ComposerDraftsMap, PanelBucketState } from "./appUtils";

interface Params {
  sessionIndicesRef: MutableRefObject<Record<string, SessionIndex>>;

  activeBucketRef: MutableRefObject<string>;
  setPanelByBucket: Dispatch<SetStateAction<Record<string, PanelBucketState>>>;
  mainChatRef: MutableRefObject<MainChatLocalMap>;
  dispatchMain: Dispatch<MainChatAction>;
  engineToBucketRef: MutableRefObject<Map<string, string>>;
  runningBucketRef: MutableRefObject<string | null>;
  setBusyForKey: (bucket: string, busy: boolean) => void;
  setUnreadBuckets: Dispatch<SetStateAction<Set<string>>>;
  setQueuedInputs: Dispatch<SetStateAction<QueuedInputState>>;
  setComposerDrafts: Dispatch<SetStateAction<ComposerDraftsMap>>;
}

/** Reconcile a successful history-page mutation with the loaded sidebar projection. */
export function useSessionHistorySync(params: Params) {
  // An IPC may finish after its page unmounts or another session becomes active.
  const latest = useRef(params);
  latest.current = params;

  const onSessionDeleted = useCallback((engineId: string) => {
    const current = latest.current;
    const deletedBuckets = new Set<string>();
    for (const [key, index] of Object.entries(current.sessionIndicesRef.current)) {
      const projectId = key === NO_REPO_KEY ? null : key;
      for (const session of index.sessions) {
        if ((session.engineSessionId ?? session.id) !== engineId) continue;
        deleteSessionLocal(projectId, session.id);
        const bucket = bucketKey(projectId, session.id);
        deletedBuckets.add(bucket);
        void forgetSessionTerminals(bucket);
        clearPanelState(bucket);
        if (current.activeBucketRef.current === bucket)
          current.activeBucketRef.current = bucketKey(projectId, null);
      }
    }
    // Main already stopped the runtime. Only forget the renderer's cached binding.
    forgetExternalRuntimeSession(engineId);
    if (deletedBuckets.size === 0) return;

    current.sessionIndicesRef.current = workbenchDirectory.snapshot();
    current.setPanelByBucket((previous) => {
      const next = { ...previous };
      for (const bucket of deletedBuckets) delete next[bucket];
      return next;
    });
    current.setQueuedInputs((previous) => {
      const next = { ...previous };
      for (const bucket of deletedBuckets) delete next[bucket];
      return next;
    });
    current.setComposerDrafts((previous) => {
      const next = { ...previous };
      for (const bucket of deletedBuckets) delete next[bucket];
      return next;
    });
    current.setUnreadBuckets((previous) => {
      const next = new Set(previous);
      for (const bucket of deletedBuckets) next.delete(bucket);
      return next;
    });
    for (const [id, bucket] of current.engineToBucketRef.current) {
      if (deletedBuckets.has(bucket)) current.engineToBucketRef.current.delete(id);
    }
    const remaining = { ...current.mainChatRef.current };
    for (const bucket of deletedBuckets) {
      current.setBusyForKey(bucket, false);
      if (current.runningBucketRef.current === bucket) current.runningBucketRef.current = null;
      delete remaining[bucket];
      current.dispatchMain({ type: "forget", bucket });
    }
    current.mainChatRef.current = remaining;
  }, []);

  return { onSessionDeleted };
}
