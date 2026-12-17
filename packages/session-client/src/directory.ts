import type {
  SessionDirectoryEntry as Row,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { check, code, compareId, type Connection, type Notice } from "./protocol.js";

type Project = {
  rows: Map<string, Row>;
  version: number;
  cursor?: string;
  page: number;
  loading: boolean;
  buffered: Update[];
  globalRows: Set<string>;
};
type Update = Extract<
  Notice,
  { method: "session-v2/session/upserted" | "session-v2/session/removed" }
>["params"];
type Write = SessionV3Result<
  "session-v2/sessions/updateSettings" | "session-v2/sessions/updateMeta"
>;
export type DirectoryOptions = { includeArchived?: boolean; limit?: number; global?: boolean };
export type DirectoryView = Pick<
  Directory,
  "rows" | "version" | "more" | "next" | "refresh" | "close" | "error" | "loading"
>;
type Owner = {
  connection(): Connection;
  changed(): void;
  row(row: Row): void;
  blocked(id: string): boolean;
  revoke(id: string): void;
  forget(directory: Directory): void;
};
function compare(a: Row, b: Row) {
  return (
    Number(b.pinnedAt !== undefined) - Number(a.pinnedAt !== undefined) ||
    b.lastActivityAt - a.lastActivityAt ||
    compareId(a.sessionId, b.sessionId)
  );
}
export class Directory {
  private projects = new Map<string, Project>();
  private generation = 0;
  private closed = false;
  private stop?: () => void;
  private sequence = 0;
  private resets = 0;
  private latest?: Promise<void>;
  readonly global: boolean;
  error?: unknown;
  constructor(
    private owner: Owner,
    readonly ids: string[],
    private options: DirectoryOptions,
  ) {
    check(ids.length && new Set(ids).size === ids.length, "Expected distinct projects");
    this.global = !!options.global || ids.length > 1;
    for (const id of ids)
      this.projects.set(id, {
        version: -1,
        page: 0,
        loading: false,
        rows: new Map(),
        buffered: [],
        globalRows: new Set(),
      });
  }
  get scope() {
    return this.global ? undefined : this.ids[0];
  }
  rows(id: string): Row[] {
    return [...(this.projects.get(id)?.rows.values() ?? [])].sort(compare);
  }
  more(id: string) {
    return !!this.projects.get(id)?.cursor;
  }
  version(id: string) {
    return this.projects.get(id)?.version;
  }
  get loading() {
    return [...this.projects.values()].some((p) => p.loading);
  }
  disconnect() {
    this.generation++;
    this.stop?.();
    this.stop = undefined;
    for (const p of this.projects.values()) {
      p.loading = false;
      p.buffered = [];
    }
  }
  close() {
    this.disconnect();
    this.closed = true;
    this.projects.clear();
    this.owner.forget(this);
  }
  drop(id: string) {
    for (const p of this.projects.values()) {
      p.rows.delete(id);
      p.globalRows.delete(id);
      p.buffered = p.buffered.filter(
        (u) => ("session" in u ? u.session.sessionId : u.sessionId) !== id,
      );
    }
  }
  restart() {
    if (++this.resets > 2) {
      this.disconnect();
      this.error = Error("Repeated directory reset");
      this.owner.changed();
      return;
    }
    void this.refresh().catch(() => {});
  }
  async refresh(): Promise<void> {
    const request = (this.latest = this.readDirectory());
    try {
      await request;
    } catch (error) {
      if (this.closed || this.latest === request) throw error;
      // A stream resync replaced an in-flight first list. Its caller still
      // owns this handle and waits for the new list, not the obsolete RPC.
      await this.latest;
    }
  }
  private async readDirectory() {
    check(!this.closed);
    this.disconnect();
    const gen = this.generation,
      c = this.owner.connection();
    this.error = undefined;
    for (const p of this.projects.values()) p.loading = true;
    this.owner.changed();
    try {
      if (c.push(true)) {
        const offer = c.offer(
          true,
          () =>
            c.rpc("session-v2/sessions/subscribeDirectory", {
              hostId: c.hostId,
              ...(!this.global && { projectId: this.scope }),
            }),
          (n) => this.notice(c, n),
          () => this.restart(),
        );
        this.stop = offer.close;
        const reply = await offer.ready;
        check(gen === this.generation);
        this.sequence = reply.directoryVersion;
        offer.flush();
      }
      check(gen === this.generation);
      await Promise.all(this.ids.map((id) => this.load(id, false)));
      check(gen === this.generation);
      this.resets = 0;
    } catch (e) {
      if (gen === this.generation) this.failed(e);
      throw e;
    }
  }
  private failed(e: unknown) {
    this.disconnect();
    this.error = e;
    if (code(e) === -32010) {
      for (const p of this.projects.values()) for (const id of p.rows.keys()) this.owner.revoke(id);
      this.close();
    }
    this.owner.changed();
  }
  async next(id: string) {
    const p = this.projects.get(id);
    check(p && !p.loading);
    if (!p.cursor) return;
    await this.load(id, true);
  }
  private async load(id: string, append: boolean): Promise<void> {
    const c = this.owner.connection(),
      gen = this.generation,
      p = this.projects.get(id)!;
    const attempt = ++p.page;
    p.loading = true;
    try {
      const reply = await c.rpc("session-v2/sessions/list", {
        hostId: c.hostId,
        projectId: id,
        ...(this.options.includeArchived && { includeArchived: true }),
        ...(this.options.limit && { limit: this.options.limit }),
        ...(append && { cursor: p.cursor }),
      });
      check(gen === this.generation && attempt === p.page);
      check(
        reply.hostId === c.hostId &&
          reply.projectId === id &&
          reply.sessions.every((r) => r.hostId === c.hostId && r.projectId === id),
        "Directory scope mismatch",
      );
      if (reply.directoryVersion >= p.version) {
        if (!append) {
          p.rows.clear();
          p.globalRows.clear();
        }
        p.version = reply.directoryVersion;
        p.cursor = reply.nextCursor;
        for (const row of reply.sessions)
          if (!append || !p.globalRows.has(row.sessionId)) this.put(p, row);
      }
      p.loading = false;
      const updates = p.buffered;
      p.buffered = [];
      for (const update of updates) this.apply(p, update);
      this.owner.changed();
    } catch (e) {
      if (gen !== this.generation || p.page !== attempt) throw e;
      if (append && (code(e) === -32021 || code(e) === -32602)) return this.load(id, false);
      this.failed(e);
      throw e;
    }
  }
  private put(p: Project, r: Row) {
    if (this.owner.blocked(r.sessionId)) return;
    if (
      r.parentSessionId !== undefined ||
      (!this.options.includeArchived && r.archivedAt !== undefined)
    )
      p.rows.delete(r.sessionId);
    else p.rows.set(r.sessionId, r);
    this.owner.row(r);
  }
  private notice(c: Connection, event: Notice) {
    if (
      event.method !== "session-v2/session/upserted" &&
      event.method !== "session-v2/session/removed"
    )
      return;
    const u = event.params;
    if (
      ("session" in u ? u.session.hostId : u.hostId) !== c.hostId ||
      u.directoryVersion < this.sequence
    )
      return;
    this.sequence = u.directoryVersion;
    for (const [id, p] of this.projects) {
      if ("session" in u && id !== u.session.projectId) continue;
      if (p.loading) {
        if (p.buffered.length >= 4096) {
          this.restart();
          return;
        }
        p.buffered.push(u);
      } else this.apply(p, u);
    }
    this.owner.changed();
  }
  private apply(p: Project, u: Update) {
    // A global notice carries a commit sequence, never a project version.
    if (!this.global && u.directoryVersion < p.version) return;
    const id = "session" in u ? u.session.sessionId : u.sessionId;
    if (this.global) p.globalRows.add(id);
    else p.version = u.directoryVersion;
    if ("session" in u) this.put(p, u.session);
    else p.rows.delete(id);
  }
  write(sessionId: string, result: Write) {
    for (const [id, p] of this.projects) {
      const row = p.rows.get(sessionId);
      if (
        ("session" in result ? result.session.projectId !== id : !row) ||
        result.directoryVersion <= p.version ||
        p.globalRows.has(sessionId)
      )
        continue;
      p.version = result.directoryVersion;
      this.put(
        p,
        "session" in result
          ? result.session
          : { ...row!, settings: result.settings, effective: result.effective },
      );
    }
  }
}
