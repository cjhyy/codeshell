import {
  unassignedSessionProject,
  type SessionDirectoryEntry,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";

type Command = SessionV3Params<"session-v2/sessions/resolveWriter">;
type Outcome = SessionV3Result<"session-v2/sessions/resolveWriter">["outcome"];
type Row = Pick<SessionDirectoryEntry, "sessionId" | "createdAt" | "projectId">;

/** A provider's evidence for a particular Session generation. The adapter holds
 * its private binding. No client can choose which provider thread to act on. */
interface Conflict {
  createdAt: number;
  projectId?: string;
  cwd: string;
  model?: string;
  retry(check: () => void): Promise<boolean>;
  fork(check: () => void): Promise<(child: string) => void>;
}

type Entry = {
  conflict: Conflict;
  project: string;
  forks: Map<string, Outcome>;
};

/** One per Host. An occupied observation remains until a successful check or
 * runtime replacement. Never infer availability from a timeout or disconnect. */
export class SessionWriters {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly changed: (sessionId: string, project: string) => void,
    private readonly create: (
      source: SessionDirectoryEntry,
      bind: (id: string) => void,
      check: () => void,
    ) => Promise<string>,
  ) {}

  report = (id: string, conflict?: Conflict) => {
    const prior = this.entries.get(id);
    if (conflict) {
      const project = conflict.projectId ?? unassignedSessionProject;
      this.entries.set(id, { conflict, project, forks: new Map() });
      this.changed(id, project);
    } else if (prior) {
      this.entries.delete(id);
      this.changed(id, prior.project);
    }
  };

  tracks(id: string) {
    return this.entries.has(id);
  }

  occupied(row: Row & { cwd: string; model?: string }) {
    const entry = this.entries.get(row.sessionId);
    return (
      !!entry &&
      entry.project === row.projectId &&
      entry.conflict.createdAt === row.createdAt &&
      entry.conflict.cwd === row.cwd &&
      (!row.model || !entry.conflict.model || row.model === entry.conflict.model)
    );
  }

  /** Called inside the same per-Session command queue as input admission. */
  async resolve(
    request: Command,
    source: SessionDirectoryEntry,
    check: () => void,
    revalidate: () => Promise<void>,
  ): Promise<Outcome> {
    const { sessionId, action, operationId } = request;
    check();
    if (
      source.sessionId !== sessionId ||
      source.hostId !== request.hostId ||
      request.createdAt !== source.createdAt ||
      source.archivedAt !== undefined ||
      source.parentSessionId ||
      source.source.origin === "cli-room" ||
      source.runState === "running" ||
      source.runState === "waiting"
    )
      return { kind: "failed" };
    const entry = this.entries.get(sessionId);
    if (
      !entry ||
      !this.occupied({ ...source, model: source.settings.model, cwd: source.workspace?.root ?? "" })
    )
      return { kind: "failed" };
    const current = () => {
      check();
      if (this.entries.get(sessionId) !== entry) throw Error("Session writer changed");
    };
    if (action === "retry") {
      const available = await entry.conflict.retry(current);
      await revalidate();
      current();
      if (!available) return { kind: "occupied" };
      this.report(sessionId);
      return { kind: "available" };
    }
    const previous = entry.forks.get(operationId);
    if (previous) return previous;
    // A lost response must not repeat the provider fork or silently switch
    // the parent to another thread. Only record the new id after registration.
    if (entry.forks.size >= 128) return { kind: "failed" };
    entry.forks.set(operationId, { kind: "failed" });
    const bind = await entry.conflict.fork(current);
    await revalidate();
    current();
    const child = await this.create(source, bind, current);
    const outcome = { kind: "forked", sessionId: child } as const;
    entry.forks.set(operationId, outcome);
    current();
    return outcome;
  }
}
