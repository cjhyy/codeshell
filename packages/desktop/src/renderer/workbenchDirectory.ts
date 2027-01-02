import { withCurrentProjection } from "../shared/current-projection.js";
import type { Hello } from "@cjhyy/code-shell-session-client";
import type { SessionDirectoryEntry, SessionMetaPatch } from "@cjhyy/code-shell-core/session-v2";
import { NO_REPO_KEY, type SessionIndex, type SessionSummary } from "../shared/workbench-session";
import { workbenchClient } from "./session-connection";

type Selection = { read(): string | null; write(id: string | null): void };
type Index = Record<string, SessionIndex>;
const empty: SessionIndex = { sessions: [], activeSessionId: null };

function summary(row: SessionDirectoryEntry): SessionSummary {
  const choice = row.profileChoice;
  return {
    id: row.sessionId,
    engineSessionId: row.sessionId,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.lastActivityAt,
    ...(row.titleSource === "custom" && { titleManual: true }),
    ...(row.pinnedAt !== undefined && { pinned: true }),
    ...(row.archivedAt !== undefined && { archived: true }),
    ...(row.source.origin === "automation" && { source: "automation" }),
    ...(row.team && { teamId: row.team.id, teamRole: row.team.role }),
    ...(row.modelSource && { modelSource: row.modelSource }),
    ...(choice && { profileChoice: choice }),
    ...(choice?.kind === "profile" && { workspaceProfile: choice.name }),
    runStatus: row.runState,
    directory: row,
  };
}

/** A window's live projection of the authorized directory plus unsent drafts.
 * A draft ceases to own its row as soon as the Host publishes that id. */
export class WorkbenchDirectory {
  private indices: Index = {};
  private listeners = new Set<() => void>();
  private restore = true;
  private leaving = false;
  private saved: string | null = null;
  private previous: SessionDirectoryEntry[] = [];
  private scope = "";
  private drafts = new Map<string, { key: string; row: SessionSummary }>();
  private pendingArchive = new Set<string>();
  private publishedOn?: Hello;
  /** Only a successful listing can make a replacement port ready for queued work. */
  connection = () => this.publishedOn;
  private reader?: { read: () => Promise<boolean>; pending?: Promise<boolean> };
  constructor(private readonly selection?: Selection) {}
  snapshot = () => this.indices;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  project(project: string | null) {
    return this.indices[project ?? NO_REPO_KEY] ?? empty;
  }
  private emit(next: Index) {
    this.indices = next;
    for (const listener of this.listeners) listener();
  }
  private remember(id: string | null) {
    this.saved = id;
    try {
      this.selection?.write(id);
    } catch {
      /* Quota cannot revoke an in-memory selection. */
    }
  }
  get activeProject() {
    const key = Object.keys(this.indices).find(
      (k) => this.indices[k]?.activeSessionId === this.saved && this.saved,
    );
    return key === NO_REPO_KEY ? null : key;
  }
  attach(refresh?: () => Promise<boolean>) {
    this.reader = refresh && { read: refresh };
  }
  async refresh(): Promise<boolean> {
    const reader = this.reader;
    if (!reader) return false;
    // Delegation announcements may resolve out of order. Let each try its read
    // immediately, retaining the active list if the transport declines a second.
    const request = reader.read().then((loaded) => this.reader === reader && loaded);
    reader.pending ??= request;
    try {
      return await request;
    } finally {
      if (reader.pending === request) reader.pending = undefined;
    }
  }
  async refreshAfterRegistration(): Promise<boolean> {
    const reader = this.reader;
    // A list started before the fork can only prove the older snapshot.
    if (reader?.pending) {
      await reader.pending;
      if (this.reader !== reader) return false;
      if (reader.pending) return reader.pending;
    }
    return this.refresh();
  }
  /** Invalidate pending reads and force a fresh project reconciliation
   * even if both ports report zero registered sessions. */
  rebind() {
    // Main can offer a replacement port to the same document after a
    // cancelled navigation. Check the saved id against its fresh listing.
    if (this.leaving) this.restore = true;
    this.leaving = false;
    this.attach(this.reader?.read);
    this.scope = "";
    this.publishedOn = undefined;
  }
  beginNavigation = () => {
    this.leaving = true;
  };
  disconnect() {
    this.rebind();
    this.previous = [];
    this.restore = true;
    this.drafts.clear();
    this.pendingArchive.clear();
    this.emit({});
  }
  publish(
    rows: SessionDirectoryEntry[],
    unassigned?: string,
    projects?: readonly string[],
    revoked?: (id: string) => boolean,
    connection?: Hello,
  ) {
    const next: Index = Object.create(null);
    const keyFor = (id: string) => (id === unassigned ? NO_REPO_KEY : id);
    const available = projects && new Set(projects.map(keyFor));
    const scope = JSON.stringify([unassigned, projects]);
    // A newly issued draft can precede the first listing of its project.
    // Replaying an unchanged snapshot does not revoke that draft. A changed
    // scope still reconciles every row, including drafts, below.
    if (
      !this.restore &&
      this.publishedOn === connection &&
      this.scope === scope &&
      !(revoked && [...this.drafts.keys()].some(revoked)) &&
      this.previous.length === rows.length &&
      this.previous.every((r, i) => r === rows[i])
    )
      return;
    this.publishedOn = connection;
    this.scope = scope;
    this.previous = rows;
    if (this.restore) {
      try {
        this.saved = this.selection?.read() ?? null;
      } catch {
        this.saved = null;
      }
    }
    const group = (key: string) =>
      next[key] ?? (next[key] = { sessions: [], activeSessionId: null });
    // Carry only window-local presentation across draft admission. A Host
    // message may register a member before the user ever opens its Session.
    const local = new Map(
      Object.entries(this.indices).flatMap(([key, i]) =>
        i.sessions.filter((r) => r.cronJobId || r.teamView).map((r) => [r.id, { key, row: r }] as const),
      ),
    );
    for (const row of rows) {
      if (
        row.parentSessionId ||
        row.source.origin === "cli-room" ||
        (available && !available.has(keyFor(row.projectId)))
      )
        continue;
      const key = keyFor(row.projectId);
      this.drafts.delete(row.sessionId);
      const view = summary(row);
      const prior = local.get(row.sessionId);
      if (prior?.key === key) {
        if (view.source === "automation" && prior.row.cronJobId) view.cronJobId = prior.row.cronJobId;
        // Registration and the first metadata write can arrive separately.
        // After confirmation, a removed/changed team invalidates the snapshot.
        const team = prior.row.teamView;
        if (team && (
          (!prior.row.directory?.team && !row.team) ||
          (row.team && row.team.id === team.launchId &&
            row.team.role === (row.sessionId === team.leadSessionId ? "lead" : "member"))
        )) view.teamView = team;
      }
      if (this.pendingArchive.has(row.sessionId)) view.archived = true;
      group(key).sessions.push(view);
    }
    for (const [id, draft] of this.drafts) {
      if (revoked?.(id) || (available && !available.has(draft.key))) {
        this.drafts.delete(id);
        continue;
      }
      group(draft.key).sessions.unshift(draft.row);
    }
    let found = false;
    for (const [key, index] of Object.entries(next)) {
      const wanted = this.restore ? this.saved : this.indices[key]?.activeSessionId;
      if (wanted && index.sessions.some((s) => s.id === wanted && !s.archived)) {
        index.activeSessionId = wanted;
        if (wanted === this.saved) found = true;
      }
    }
    this.restore = false;
    // Main revokes the departing document before pagehide. A pending watch
    // may then drop a row. Clear it from this view immediately, but let the
    // next authorized directory decide whether the saved id is still valid.
    if (this.saved && !found && !this.leaving) this.remember(null);
    this.emit(next);
  }
  select(project: string | null, id: string | null) {
    const index = this.project(project);
    const activeSessionId =
      id && index.sessions.some((s) => s.id === id && !s.archived) ? id : null;
    this.restore = false;
    this.remember(activeSessionId);
    const next = { ...index, activeSessionId };
    this.emit({ ...this.indices, [project ?? NO_REPO_KEY]: next });
    return next;
  }
  addDraft(project: string | null, row: SessionSummary, activate: boolean) {
    const key = project ?? NO_REPO_KEY;
    const index = this.project(project);
    this.drafts.set(row.id, { key, row });
    const next = {
      sessions: [row, ...index.sessions.filter((s) => s.id !== row.id)],
      activeSessionId: activate ? row.id : index.activeSessionId,
    };
    if (activate) this.remember(row.id);
    this.restore = false;
    this.emit({ ...this.indices, [key]: next });
    return next;
  }
  edit(project: string | null, id: string, update: (row: SessionSummary) => SessionSummary) {
    const index = this.project(project);
    const sessions = index.sessions.map((row) => {
      if (row.id !== id) return row;
      const next = update(row);
      const draft = this.drafts.get(id);
      if (draft) draft.row = next;
      return next;
    });
    const next = { ...index, sessions };
    this.emit({ ...this.indices, [project ?? NO_REPO_KEY]: next });
    return next;
  }
  forget(project: string | null, id: string) {
    this.drafts.delete(id);
    const index = this.project(project);
    const next = {
      sessions: index.sessions.filter((row) => row.id !== id),
      activeSessionId: index.activeSessionId === id ? null : index.activeSessionId,
    };
    if (this.saved === id) this.remember(null);
    this.emit({ ...this.indices, [project ?? NO_REPO_KEY]: next });
    return next;
  }
  hideProject(project: string) {
    const next = { ...this.indices };
    if (next[project]?.activeSessionId === this.saved) this.remember(null);
    delete next[project];
    for (const [id, draft] of this.drafts) if (draft.key === project) this.drafts.delete(id);
    this.emit(next);
  }
  archivePending(project: string | null, id: string, active: boolean) {
    if (active) this.pendingArchive.add(id);
    else this.pendingArchive.delete(id);
    const row = this.project(project).sessions.find((row) => row.id === id);
    if (!row) return;
    if (row.pendingFirstRun) return;
    this.edit(project, id, (row) => ({
      ...row,
      archived: active || row.directory?.archivedAt !== undefined,
    }));
    if (active && this.project(project).activeSessionId === id) this.select(project, null);
  }
  async bindRegistered(
    port: {
      hostId: string;
      verify(): void;
      client: {
        updateMeta(
          input: SessionMetaPatch & { hostId: string; sessionId: string; operationId: string },
        ): Promise<unknown>;
      };
    },
    sessionId: string,
    patch: SessionMetaPatch,
  ) {
    // Registration, title generation and the first turn all publish together.
    // Keep the operation identity across a busy projection and let the write
    // settle before starting a fresh listing of the registered session.
    try {
      if (Object.keys(patch).length) {
        const input = {
          hostId: port.hostId,
          sessionId,
          operationId: crypto.randomUUID(),
          ...patch,
        };
        await withCurrentProjection(port.verify, () => port.client.updateMeta(input));
      }
    } finally {
      await this.refreshAfterRegistration();
    }
  }
  async meta(project: string | null, id: string, patch: SessionMetaPatch) {
    const row = this.project(project).sessions.find((row) => row.id === id);
    if (!row) throw Error("Session unavailable");
    if (row.pendingFirstRun) {
      if (patch.archived && this.project(project).activeSessionId === id)
        this.select(project, null);
      this.edit(project, id, (s) => ({
        ...s,
        ...(patch.customTitle && { title: patch.customTitle, titleManual: true }),
        ...(patch.pinned !== undefined && { pinned: patch.pinned }),
        ...(patch.archived !== undefined && { archived: patch.archived }),
      }));
      return;
    }
    const client = workbenchClient(),
      hello = client?.hello;
    if (!hello || !client || row.directory?.hostId !== hello.hostId)
      throw Error("Session unavailable");
    await client.updateMeta({
      hostId: hello.hostId,
      sessionId: id,
      operationId: crypto.randomUUID(),
      ...patch,
    });
    if (hello !== client.hello) throw Error("Session changed");
  }
}
function selectionKey() {
  return "codeshell.selectedSession." + window.codeshell.workbenchSlot;
}
export const workbenchDirectory = new WorkbenchDirectory({
  read: () => localStorage.getItem(selectionKey()),
  write: (id) => {
    if (id) localStorage.setItem(selectionKey(), id);
    else localStorage.removeItem(selectionKey());
  },
});
