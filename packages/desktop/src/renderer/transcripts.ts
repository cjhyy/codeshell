import type { RendererStreamEvent } from "../preload/types";
import { NO_REPO_KEY, type SessionIndex, type SessionSummary } from "../shared/workbench-session";
import {
  sessionProfileChoice,
  sessionProfileChoiceFields,
  type SessionProfileChoice,
} from "./sessionProfileChoice";
import { workbenchDirectory } from "./workbenchDirectory";
export type { SessionIndex, SessionSummary } from "../shared/workbench-session";
import type { MessagesReducerState } from "./types";
import { applyStreamEvent } from "./types";
import { compareOutputCursors } from "@cjhyy/code-shell-web";

/** Legacy byte value for the no-project conversation bucket. */
export { NO_REPO_KEY };

/** Fold persisted transcript stream events through the renderer's canonical reducer. */
export function applyTranscriptStreamEvent(
  state: MessagesReducerState,
  event: RendererStreamEvent,
  clock: () => number | undefined = Date.now,
): MessagesReducerState {
  if (event.type !== "context_transfer") {
    if (
      event.outputCursor &&
      state.outputCursor &&
      compareOutputCursors(event.outputCursor, state.outputCursor) !== undefined &&
      compareOutputCursors(event.outputCursor, state.outputCursor)! <= 0
    )
      return state;
    const next = applyStreamEvent(state, event, clock);
    return event.outputCursor ? { ...next, outputCursor: event.outputCursor } : next;
  }
  return {
    ...state,
    messages: [
      ...state.messages,
      {
        kind: "context_boundary",
        id: `context-transfer:${event.sourceSessionId}:${event.fromEventId}:${event.toEventId}`,
        strategy: "summary",
        before: 0,
        after: 0,
        contextTransfer: {
          summary: event.summary,
          sourceSessionId: event.sourceSessionId,
          fromEventId: event.fromEventId,
          toEventId: event.toEventId,
          sourceEventCount: event.sourceEventCount,
          estimatedTokens: event.estimatedTokens,
        },
      },
    ],
  };
}

/**
 * Placeholder title a session wears until auto-titled from the first user
 * prompt. Used BOTH as the stored default and as the "still unnamed?" test in
 * `touchSession`, so it must be a single stable constant — never a translated
 * string, or a UI-language switch would break the equality check and leave the
 * title stuck. When the sidebar gains i18n, translate this at the render site
 * only (compare against this constant, display via `t()`). The value is kept
 * as the legacy "新对话" literal so existing stored sessions still match.
 */
export const DEFAULT_SESSION_TITLE = "新对话";
/** Resolve a project id (or null) to its byte-compatible bucket segment. */
export function projectBucketSegment(projectId: string | null): string {
  return projectId ?? NO_REPO_KEY;
}

/** @deprecated Use projectBucketSegment; retained for renderer API compatibility. */
export const repoKeyOf = projectBucketSegment;

/**
 * Canonical transcripts-map / sidebar-status bucket key:
 *   `${projectId ?? NO_REPO_KEY}::${sessionId ?? "_none_"}`
 *
 * This is the SINGLE source of truth — App.tsx (map build), Sidebar.tsx (row
 * lookup), and streamRouting.ts all use it. The output MUST stay byte-identical
 * across versions so persisted/runtime keys keep matching. The `_none_` only
 * matters for a null sessionId (draft/global edge cases) — keep it.
 */
export function bucketKey(projectId: string | null, sessionId: string | null): string {
  return `${projectBucketSegment(projectId)}::${sessionId ?? "_none_"}`;
}

/** Suffix of the shared per-project draft bucket (null sessionId). */
export const DRAFT_BUCKET_SUFFIX = "::_none_";

/** True for the shared per-project draft slot (`<project-id>::_none_`). */
export function isDraftBucket(bucket: string): boolean {
  return bucket.endsWith(DRAFT_BUCKET_SUFFIX);
}

/**
 * Per-bucket override maps (permission/goal) are keyed by bucketKey. A DRAFT has
 * a null sessionId, so every draft in a project collapses to the SHARED
 * `<project-id>::_none_` slot — which, left unmanaged, makes one draft's choice
 * "粘连" onto the next 新对话 (#11). These two helpers keep that slot honest:
 *
 *  - migrateBucketOverride: when a draft solidifies into a real session (first
 *    send), move its override onto the real bucket so the choice FOLLOWS the
 *    session, and drop the shared draft slot.
 *  - clearBucketOverride: when entering a fresh draft (新对话), drop the shared
 *    slot so a previous draft's choice doesn't carry over.
 *
 * Generic over the value type so it serves both permissionOverrides and
 * goalOverrides. Returns the SAME object reference when nothing changed, so a
 * React setState updater can no-op cleanly.
 */
export function migrateBucketOverride<V>(
  prev: Record<string, V>,
  fromBucket: string,
  toBucket: string,
): Record<string, V> {
  if (fromBucket === toBucket) return prev;
  if (!(fromBucket in prev)) return prev;
  const value = prev[fromBucket]!;
  const { [fromBucket]: _drop, ...rest } = prev;
  return { ...rest, [toBucket]: value };
}

export function clearBucketOverride<V>(prev: Record<string, V>, bucket: string): Record<string, V> {
  if (!(bucket in prev)) return prev;
  const { [bucket]: _drop, ...rest } = prev;
  return rest;
}

export function migrateProjectBucketOverrides<V>(
  prev: Record<string, V>,
  projectIdRemap: Record<string, string>,
): Record<string, V> {
  const remaps = Object.entries(projectIdRemap).filter(([from, to]) => from && to && from !== to);
  if (remaps.length === 0) return prev;

  let next: Record<string, V> | null = null;
  for (const [bucket, value] of Object.entries(prev)) {
    for (const [from, to] of remaps) {
      const prefix = `${from}::`;
      if (!bucket.startsWith(prefix)) continue;
      const targetBucket = `${to}${bucket.slice(from.length)}`;
      next ??= { ...prev };
      delete next[bucket];
      if (!(targetBucket in next)) next[targetBucket] = value;
      break;
    }
  }
  return next ?? prev;
}

/** @deprecated Use migrateProjectBucketOverrides. */
export const migrateRepoBucketOverrides = migrateProjectBucketOverrides;
/**
 * Per-(project, session) right-dock panel state (open/tabs/activeId). The dock's
 * visibility and tab set ride with the conversation: switching sessions
 * restores that session's panels. `panelWidth` stays global (not keyed here).
 *
 * Draft sessions (null sessionId) collapse to the shared `<project-id>::_none_` slot
 * via bucketKey, matching how permission/goal overrides bucket drafts.
 */
export interface PanelStateSnapshot<K extends string = string> {
  open: boolean;
  tabs: { id: string; kind: K; terminalName?: string; restore?: unknown }[];
  activeId: string | null;
}

/** A tab's rebuild recipe; anything bigger is not a recipe, so drop it. */
const RESTORE_MAX_CHARS = 16 * 1024;

function readRestore(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  try {
    const text = JSON.stringify(value);
    return text && text.length <= RESTORE_MAX_CHARS ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

const EMPTY_PANEL_STATE: PanelStateSnapshot = { open: false, tabs: [], activeId: null };

function panelStateKey(bucket: string): string {
  return `codeshell.panelState.${bucket}`;
}

/** Load the saved panel state for a bucket, or a closed/empty default. */
export function loadPanelState<K extends string = string>(bucket: string): PanelStateSnapshot<K> {
  try {
    if (typeof localStorage === "undefined")
      return { ...(EMPTY_PANEL_STATE as PanelStateSnapshot<K>) };
    const raw = localStorage.getItem(panelStateKey(bucket));
    if (!raw) return { ...(EMPTY_PANEL_STATE as PanelStateSnapshot<K>) };
    const parsed = JSON.parse(raw) as Partial<PanelStateSnapshot<K>>;
    // Restore tab identity and user-assigned terminal names: a CC Room tab's task binding refers to an
    // in-memory request that does not survive a reload.
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs
          .filter(
            (t): t is { id: string; kind: K; terminalName?: string; restore?: unknown } =>
              !!t && typeof t.id === "string" && typeof (t as { kind?: unknown }).kind === "string",
          )
          .map((t) => {
            const { id, kind, terminalName } = t;
            const restore = readRestore(t.restore);
            const base =
              kind === "terminal" && typeof terminalName === "string" && terminalName.trim()
                ? { id, kind, terminalName: terminalName.trim().slice(0, 64) }
                : { id, kind };
            return restore === undefined ? base : { ...base, restore };
          })
      : [];
    return {
      open: parsed.open === true,
      tabs,
      activeId: typeof parsed.activeId === "string" ? parsed.activeId : null,
    };
  } catch {
    return { ...(EMPTY_PANEL_STATE as PanelStateSnapshot<K>) };
  }
}

/**
 * Drop a bucket's saved panel state entirely. Used when starting a fresh
 * draft so the shared per-project "_none_" slot doesn't carry a previous
 * draft's panel layout into the new conversation (mirrors how permission/
 * goal/model overrides clear the draft bucket).
 */
export function clearPanelState(bucket: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(panelStateKey(bucket));
  } catch {
    // localStorage may be unavailable (SSR / private mode) — best effort.
  }
}

/** Persist a bucket's panel state. Closed + empty clears the key to avoid clutter. */
export function savePanelState<K extends string>(
  bucket: string,
  state: PanelStateSnapshot<K>,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (!state.open && state.tabs.length === 0) {
      localStorage.removeItem(panelStateKey(bucket));
      return;
    }
    localStorage.setItem(panelStateKey(bucket), JSON.stringify(state));
  } catch {
    // localStorage may be unavailable (SSR / private mode) — best effort.
  }
}
export function makeSessionId(): string {
  // crypto.randomUUID() is collision-proof across renderer processes;
  // a module-level counter would reset on reload and run independently
  // per BrowserWindow, so two windows opening "新对话" in the same
  // millisecond used to produce identical ids that then clobbered each
  // other's localStorage bucket.
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `s-${Date.now().toString(36)}-${rand}`;
}

export interface CreateSessionOptions {
  /** Defaults to true. Background producers such as Mimi must not steal the active chat. */
  activate?: boolean;
  /** Bind the new Session to one workspace profile/digital human. */
  workspaceProfile?: string;
  /** Three-state choice for the new Session; wins over `workspaceProfile`. */
  profileChoice?: SessionProfileChoice;
  /** Mark the Session as part of a summoned team (see SessionSummary.teamId). */
  teamId?: string;
  teamRole?: "lead" | "member";
  /** See SessionSummary.sessionBrief. */
  sessionBrief?: string;
}

/** Create a new session under `projectId`, active by default. */
export function createSession(
  projectId: string | null,
  title?: string,
  options: CreateSessionOptions = {},
): { index: SessionIndex; sessionId: string } {
  const bridge = typeof window !== "undefined" && window.codeshell?.sessionV3;
  const id = bridge ? bridge.createDraftId(projectId) : makeSessionId();
  const now = Date.now();
  const summary: SessionSummary = {
    id,
    title: title?.trim() ? title.trim() : DEFAULT_SESSION_TITLE,
    ...(title?.trim() && options.workspaceProfile && { titleManual: true }),
    createdAt: now,
    updatedAt: now,
    pendingFirstRun: true,
    ...(options.profileChoice
      ? sessionProfileChoiceFields(options.profileChoice)
      : options.workspaceProfile
        ? { workspaceProfile: options.workspaceProfile }
        : {}),
    ...(options.teamId ? { teamId: options.teamId } : {}),
    ...(options.teamRole ? { teamRole: options.teamRole } : {}),
    ...(options.sessionBrief ? { sessionBrief: options.sessionBrief } : {}),
  };
  const index = workbenchDirectory.addDraft(projectId, summary, options.activate !== false);
  return { index, sessionId: id };
}

export function deleteSessionLocal(projectId: string | null, id: string) {
  return workbenchDirectory.forget(projectId, id);
}

export function setActiveSession(projectId: string | null, id: string | null) {
  return workbenchDirectory.select(projectId, id);
}

export function unbindWorkspaceProfileEverywhere(
  name: string,
  projects: readonly (string | null)[],
) {
  const touched: (string | null)[] = [];
  for (const project of projects) {
    for (const row of workbenchDirectory.project(project).sessions) {
      const choice = sessionProfileChoice(row);
      if (choice?.kind !== "profile" || choice.name !== name) continue;
      setSessionProfileChoiceLocal(project, row.id, undefined);
      if (!touched.includes(project)) touched.push(project);
    }
  }
  return touched;
}
export function setSessionWorkspaceProfileLocal(project: string | null, id: string, name?: string) {
  return workbenchDirectory.edit(
    project,
    id,
    ({ profileChoice: _old, workspaceProfile: _name, ...rest }) => ({
      ...rest,
      ...(name && { workspaceProfile: name }),
    }),
  );
}
export function setSessionProfileChoiceLocal(
  project: string | null,
  id: string,
  choice?: SessionProfileChoice,
) {
  return workbenchDirectory.edit(
    project,
    id,
    ({ profileChoice: _old, workspaceProfile: _name, ...rest }) => ({
      ...rest,
      ...(choice && sessionProfileChoiceFields(choice)),
    }),
  );
}
