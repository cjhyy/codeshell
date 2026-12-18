import {
  useCallback,
  useEffect,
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
import type { TranscriptsAction, TranscriptsMap } from "../transcriptsReducer";
import type { QueuedInputState } from "../queuedInput";
import type { ComposerDraftsMap, PanelBucketState } from "./appUtils";

interface Params {
  untitledTitle: string;
  sessionIndicesRef: MutableRefObject<Record<string, SessionIndex>>;
  setSessionIndices: Dispatch<SetStateAction<Record<string, SessionIndex>>>;
  activeBucketRef: MutableRefObject<string>;
  setPanelByBucket: Dispatch<SetStateAction<Record<string, PanelBucketState>>>;
  transcriptsRef: MutableRefObject<TranscriptsMap>;
  dispatch: Dispatch<TranscriptsAction>;
  engineToBucketRef: MutableRefObject<Map<string, string>>;
  runningBucketRef: MutableRefObject<string | null>;
  coalescersRef: MutableRefObject<Map<string, { discard(): void }>>;
  coalescerSeqRef: MutableRefObject<Map<string, number>>;
  appliedSeqRef: MutableRefObject<Map<string, number>>;
  setBusyForKey: (bucket: string, busy: boolean) => void;
  setUnreadBuckets: Dispatch<SetStateAction<Set<string>>>;
  setQueuedInputs: Dispatch<SetStateAction<QueuedInputState>>;
  setComposerDrafts: Dispatch<SetStateAction<ComposerDraftsMap>>;
}

function aliasKey(key: string, row: SessionIndex["sessions"][number]) {
  return JSON.stringify([key, row.id, row.createdAt, row.engineSessionId ?? row.id]);
}

/** Reconcile a successful history-page mutation with the loaded sidebar projection. */
export function useSessionHistorySync(params: Params) {
  // An IPC may finish after its page unmounts or another session becomes active.
  const latest = useRef(params);
  latest.current = params;

  // A workbench snapshot (including the acknowledgement of an unrelated
  // delete) can still carry the pre-rename title. Only project over that
  // exact value and alias. Drop the override on removal, rebind or local edit.
  const titles = useRef(new Map<string, { engineId: string; original: string; title: string }>());
  const projected = useRef<Record<string, SessionIndex> | undefined>(undefined);
  const projectTitles = useCallback((rename?: { engineId: string; title: string }) => {
    const current = latest.current;
    const indices = current.sessionIndicesRef.current;
    if (!rename && (!titles.current.size || projected.current === indices)) return;
    const next: typeof titles.current = new Map();
    const changed: Record<string, SessionIndex> = {};
    for (const [key, index] of Object.entries(indices)) {
      const sessions = index.sessions.map((session) => {
        const engineId = session.engineSessionId ?? session.id;
        const alias = aliasKey(key, session);
        const prior = titles.current.get(alias);
        const title = rename?.engineId === engineId ? rename.title : prior?.title;
        if (!title) return session;
        const unchanged =
          prior && (session.title === prior.title || session.title === prior.original);
        if (!unchanged && rename?.engineId !== engineId) return session;
        next.set(alias, { engineId, title, original: unchanged ? prior.original : session.title });
        return session.title === title && session.titleManual
          ? session
          : { ...session, title, titleManual: true };
      });
      if (sessions.some((row, i) => row !== index.sessions[i]))
        changed[key] = { ...index, sessions };
    }
    titles.current = next;
    projected.current = indices;
    if (!Object.keys(changed).length) return;
    current.sessionIndicesRef.current = { ...indices, ...changed };
    current.setSessionIndices((previous) => {
      // A queued workspace change can already have replaced an alias. The
      // effect below reconciles that newer snapshot on its own terms.
      const updated = { ...previous };
      for (const key of Object.keys(changed))
        if (previous[key] === indices[key]) updated[key] = changed[key];
      return updated;
    });
  }, []);
  // App mirrors the current in-memory indices before this effect.
  useEffect(() => projectTitles());
  const onSessionRenamed = useCallback(
    (engineId: string, title: string) => {
      projectTitles({ engineId, title: title.trim() || latest.current.untitledTitle });
    },
    [projectTitles],
  );

  const onSessionDeleted = useCallback((engineId: string) => {
    const current = latest.current;
    const changed: Record<string, SessionIndex> = {};
    for (const [key, row] of titles.current)
      if (row.engineId === engineId) titles.current.delete(key);
    const deletedBuckets = new Set<string>();
    for (const [key, index] of Object.entries(current.sessionIndicesRef.current)) {
      const projectId = key === NO_REPO_KEY ? null : key;
      for (const session of index.sessions) {
        if ((session.engineSessionId ?? session.id) !== engineId) continue;
        const remaining = deleteSessionLocal(projectId, session.id);
        // Deletion still clears the workbench cache. Keep Host titles for
        // the surviving in-memory aliases instead of reloading stale names.
        changed[key] = {
          ...remaining,
          sessions: remaining.sessions.map((row) => {
            const prior = titles.current.get(aliasKey(key, row));
            return prior && row.title === prior.original
              ? { ...row, title: prior.title, titleManual: true }
              : row;
          }),
        };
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

    current.sessionIndicesRef.current = { ...current.sessionIndicesRef.current, ...changed };
    current.setSessionIndices((previous) => ({ ...previous, ...changed }));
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
    const remainingTranscripts = { ...current.transcriptsRef.current };
    for (const bucket of deletedBuckets) {
      current.setBusyForKey(bucket, false);
      if (current.runningBucketRef.current === bucket) current.runningBucketRef.current = null;
      // Discard buffered deltas before evicting so a delayed flush cannot restore them.
      current.coalescersRef.current.get(bucket)?.discard();
      current.coalescersRef.current.delete(bucket);
      current.coalescerSeqRef.current.delete(bucket);
      current.appliedSeqRef.current.delete(bucket);
      delete remainingTranscripts[bucket];
      current.dispatch({ type: "evict", bucket });
    }
    current.transcriptsRef.current = remainingTranscripts;
  }, []);

  return { onSessionRenamed, onSessionDeleted };
}
