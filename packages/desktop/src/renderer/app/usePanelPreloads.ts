import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { TrackedProject } from "../projects";
import { bucketKey, projectBucketSegment, type SessionIndex } from "../transcripts";
import { getEnabledPanelEntries, PANEL_REGISTRY } from "../panels/PanelRegistry";
import { subscribePreloadChanges, preloadRevision } from "../panels/panelPreload";
import type { PanelStartupTarget } from "../../shared/panel-apps";
import type { PanelTab } from "../view";

export interface PanelPreloadPlan {
  /** Only the first local draft created while the project had no chats. */
  firstDraftBucket?: string;
  projectPath: string;
  sessionId: string | null;
  panels: { kind: PanelTab; revision: string }[];
}
export type PanelPreloads = Record<string, PanelPreloadPlan>;
interface Candidate extends PanelStartupTarget {
  projectId: string;
  sessionId: string | null;
  bucket: string;
  kind: PanelTab;
}

// The Session directory is an existing projection. Never create, select or
// restore a conversation to warm a view. Limit each project to one local owner.
type ResolveSession = (bucket: string) => string | undefined;

function firstDraft(index: SessionIndex | undefined) {
  if (index?.sessions.length !== 1) return undefined;
  const row = index.sessions[0];
  return row &&
    row.id === index.activeSessionId &&
    row.pendingFirstRun &&
    !row.engineSessionId &&
    !row.teamId &&
    !row.archived &&
    row.source !== "automation"
    ? row.id
    : undefined;
}

export function preloadCandidates(
  projects: readonly TrackedProject[],
  indices: Record<string, SessionIndex>,
  cloudProjectId: string | null,
  resolveSession: ResolveSession,
): Candidate[] {
  return projects.flatMap((project) => {
    const index = indices[projectBucketSegment(project.id)];
    if (!project.path || project.id === cloudProjectId) return [];
    const rows = (index?.sessions ?? []).filter(
      (item) =>
        !item.archived &&
        item.engineSessionId &&
        !item.pendingFirstRun &&
        item.source !== "automation" &&
        !item.teamId,
    );
    const row = rows.find((item) => item.id === index?.activeSessionId) ?? rows[0];
    // The welcome screen already has a project-only dock. An empty directory
    // can use that same root and null Session without creating a conversation.
    // Never substitute the root when a real Session fails to resolve.
    if (!row && (index?.activeSessionId || index?.sessions.length) && !firstDraft(index)) return [];
    const bucket = bucketKey(project.id, row?.id ?? null);
    const sessionId = row ? (resolveSession(bucket) ?? null) : null;
    if (row && !sessionId) return [];
    const entries = getEnabledPanelEntries({
      projectPath: project.path,
      cwd: project.path,
      engineSessionId: sessionId,
    });
    return entries.flatMap((entry) =>
      entry.owner.kind === "panel-app" &&
      entry.singleton &&
      !entry.internalOnly &&
      entry.startup?.supportsPreload &&
      entry.startup.packageDigest
        ? [
            {
              projectId: project.id,
              projectPath: project.path,
              sessionId,
              bucket,
              appId: entry.owner.appId,
              kind: entry.key,
              revision: entry.startup.revision,
            },
          ]
        : [],
    );
  });
}

export async function approvedPreloads(
  candidates: readonly Candidate[],
  api: typeof window.codeshell,
) {
  const pref = api.panelPreloadPreference;
  if (!pref || !api.cloudEnvironment?.getSelection) return [];
  const local = new Map<string, Promise<boolean>>();
  const approved = await Promise.all(
    candidates.map(async (candidate) => {
      const { projectId, projectPath, appId, revision } = candidate;
      try {
        let check = local.get(projectId);
        if (!check) {
          check = api.cloudEnvironment
            .getSelection(projectId)
            .then((result) => result?.bindingId === null);
          local.set(projectId, check);
        }
        if (!(await check) || !(await pref({ projectPath, appId, revision }))) return null;
        return candidate;
      } catch {
        return null;
      }
    }),
  );
  // Limit background Electron guests. Other panels still open normally.
  return approved.filter((item): item is Candidate => !!item).slice(0, 8);
}

function preloadPlans(items: readonly Candidate[], indices: Record<string, SessionIndex>) {
  const plans: PanelPreloads = {};
  for (const { bucket, sessionId, projectPath, projectId, kind, revision } of items) {
    const plan = (plans[bucket] ??= { projectPath, sessionId, panels: [] });
    const draft =
      sessionId === null ? firstDraft(indices[projectBucketSegment(projectId)]) : undefined;
    if (draft) plan.firstDraftBucket = bucketKey(projectId, draft);
    plan.panels.push({ kind, revision });
  }
  return plans;
}

export function usePanelPreloads(
  projects: readonly TrackedProject[],
  indices: Record<string, SessionIndex>,
  ready: boolean,
  cloudProjectId: string | null,
  resolveSession: ResolveSession,
) {
  const registry = useSyncExternalStore(
    PANEL_REGISTRY.subscribe,
    PANEL_REGISTRY.snapshot,
    PANEL_REGISTRY.snapshot,
  );
  const revision = useSyncExternalStore(subscribePreloadChanges, preloadRevision);
  // Stream and activity updates should not restart preference reads or timers.
  const key = useMemo(
    () =>
      JSON.stringify(
        ready ? preloadCandidates(projects, indices, cloudProjectId, resolveSession) : [],
      ),
    [projects, indices, ready, registry, cloudProjectId, resolveSession],
  );
  const [prepared, setPrepared] = useState<Candidate[]>([]);
  const mounted = useRef(new Set<string>());
  useEffect(() => {
    const candidates: Candidate[] = JSON.parse(key);
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void approvedPreloads(candidates, window.codeshell).then((items) => {
      if (!active) return;
      // Revalidating a catalog or adding a project must not discard ready guests.
      const existing: Candidate[] = [];
      const pending: Candidate[] = [];
      for (const item of items)
        (mounted.current.has(JSON.stringify(item)) ? existing : pending).push(item);
      function add() {
        if (!active) return;
        const item = pending.shift();
        if (item) existing.push(item);
        mounted.current = new Set(existing.map((value) => JSON.stringify(value)));
        setPrepared([...existing]);
        if (pending.length) timer = setTimeout(add, 450);
      }
      add();
    });
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, revision, registry]);
  return useMemo(() => {
    const candidates: Candidate[] = JSON.parse(key);
    const current = new Set(candidates.map((value) => JSON.stringify(value)));
    return preloadPlans(
      prepared.filter((item) => current.has(JSON.stringify(item))),
      indices,
    );
  }, [key, prepared, indices]);
}
