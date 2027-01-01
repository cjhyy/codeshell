import type {
  SessionDirectoryEntry as Row,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { check, code, compareId, type Connection, type Notice } from "./protocol.js";
import type { RevokedSessions } from "./revoked.js";

// One row authority across simultaneous project and global handles. A global
// commit has no comparable project version, so retain the last known floor.
// Replacing this object also retires a confirmation for this row alone.
type Authority = {
  version: number;
  // Only present while settings/effective are ahead of the last full row.
  settingsVersion?: number;
  // An unversioned global event cannot supersede a confirmed metadata write.
  titleWritten?: boolean;
  global: boolean;
  row?: Row;
};
type Project = {
  id: string;
  rows: Map<string, Row>;
  version: number;
  cursor?: string;
  page: number;
  loading: boolean;
  buffered: Update[];
  // Only a list describes a project page. Commits on a single row must
  // never advance the floor for unrelated rows or the stream sequence.
  records: Map<string, Authority>;
  invalidated: Set<string>;
  // Only lives for this list RPC. A write may prove a minimum version
  // before the first list supplies a row. Unversioned overlaps have no floor.
  concurrent?: Map<string, number | undefined>;
};
type Update = Extract<
  Notice,
  { method: "session-v2/session/upserted" | "session-v2/session/removed" }
>["params"];
type Write = SessionV3Result<
  "session-v2/sessions/updateSettings" | "session-v2/sessions/updateMeta"
>;
export type DirectoryOptions = {
  includeArchived?: boolean;
  limit?: number;
  global?: boolean;
  complete?: boolean;
};
export type DirectoryView = Pick<
  Directory,
  "rows" | "version" | "more" | "next" | "refresh" | "close" | "error" | "loading"
>;
type Owner = {
  connection(): Connection;
  changed(): void;
  row(row: Row): void;
  readonly blocked: RevokedSessions;
  deny(projectId: string): void;
  denied(projectId: string): boolean;
  granted(projectId: string): void;
  removed(id: string): void;
  project(id: string): string | undefined;
  snapshot(id: string): Row | undefined;
  peers(): Iterable<Directory>;
  forget(directory: Directory): void;
  /** A subscription begins. What moved before it will never be announced. */
  subscribed(): void;
};
function updateId(u: Update) {
  return "session" in u ? u.session.sessionId : u.sessionId;
}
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
    this.ask();
  }
  /** Projects not read yet. A refused one is asked for again by the next refresh. */
  private ask() {
    for (const id of this.ids)
      if (!this.projects.has(id))
        this.projects.set(id, {
          id,
          version: -1,
          page: 0,
          loading: false,
          rows: new Map(),
          buffered: [],
          records: this.shared(id),
          invalidated: new Set(),
        });
  }
  private shared(id: string): Map<string, Authority> {
    for (const peer of this.owner.peers()) {
      const p = peer.projects.get(id);
      if (p) return p.records;
    }
    return new Map();
  }
  project(sessionId: string) {
    for (const [id, p] of this.projects) if (p.records.get(sessionId)?.row) return id;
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
      p.concurrent = undefined;
      p.buffered = [];
    }
  }
  close() {
    this.disconnect();
    this.closed = true;
    this.projects.clear();
    this.owner.forget(this);
  }
  deny(id: string) {
    const p = this.projects.get(id);
    if (!p) return [];
    ++p.page;
    const ids = new Set(p.rows.keys());
    for (const [key, record] of p.records) if (record.row) ids.add(key);
    for (const update of p.buffered) if ("session" in update) ids.add(update.session.sessionId);
    this.projects.delete(id);
    if (!this.projects.size) this.disconnect();
    return ids;
  }
  drop(id: string) {
    for (const p of this.projects.values()) {
      p.rows.delete(id);
      p.records.delete(id);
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
    check(!this.closed, "Directory access revoked");
    this.disconnect();
    this.ask();
    const gen = this.generation,
      c = this.owner.connection();
    this.error = undefined;
    this.sequence = 0;
    for (const p of this.projects.values()) {
      p.loading = true;
      p.invalidated.clear();
    }
    this.owner.changed();
    try {
      if (c.push(true)) {
        const offer = c.directory(
          this.scope,
          (n) => this.notice(c, n),
          () => this.restart(),
        );
        this.stop = offer.close;
        const reply = await offer.ready;
        check(gen === this.generation);
        this.sequence = Math.max(this.sequence, reply.directoryVersion);
        offer.flush();
        this.owner.subscribed();
      }
      check(gen === this.generation);
      const ids = this.projects.keys();
      const worker = async () => {
        for (const id of ids) {
          check(gen === this.generation);
          await this.load(id, false);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, this.projects.size) }, worker));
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
      if (this.scope) this.owner.deny(this.scope);
      else for (const p of this.projects.values()) p.rows.clear();
    }
    this.owner.changed();
  }
  async next(id: string) {
    const p = this.projects.get(id);
    check(p && !p.loading);
    if (!p.cursor) return;
    await this.load(id, true);
  }
  private async read(c: Connection, id: string, cursor?: string, confirming = false) {
    const reply = await c.rpc("session-v2/sessions/list", {
      hostId: c.hostId,
      projectId: id,
      ...((confirming || this.options.includeArchived) && { includeArchived: true }),
      ...(confirming ? { limit: 64 } : this.options.limit && { limit: this.options.limit }),
      ...(cursor && { cursor }),
    });
    check(
      reply.hostId === c.hostId &&
        reply.projectId === id &&
        reply.sessions.every((r) => r.hostId === c.hostId && r.projectId === id),
      "Directory scope mismatch",
    );
    return reply;
  }
  // Complete readers publish one consistent project at a time. Keep the
  // prior page visible until the last sealed cursor has been verified.
  private async list(c: Connection, id: string, valid: () => boolean, cursor?: string) {
    if (!this.options.complete) return this.read(c, id, cursor);
    for (let attempt = 0; ; attempt++) {
      const first = await this.read(c, id);
      const sessions = [...first.sessions],
        seen = new Set<string>();
      let next = first.nextCursor;
      try {
        while (next) {
          check(valid() && !seen.has(next), "Invalid directory cursor");
          seen.add(next);
          const page = await this.read(c, id, next);
          if (page.directoryVersion !== first.directoryVersion)
            throw Object.assign(Error("Directory changed"), { code: -32021 });
          sessions.push(...page.sessions);
          next = page.nextCursor;
        }
        return { ...first, sessions, nextCursor: undefined };
      } catch (error) {
        if (!valid() || attempt >= 1 || (code(error) !== -32602 && code(error) !== -32021))
          throw error;
      }
    }
  }
  private async load(id: string, append: boolean): Promise<void> {
    const c = this.owner.connection(),
      gen = this.generation,
      p = this.projects.get(id)!;
    const attempt = ++p.page;
    const valid = () => gen === this.generation && attempt === p.page;
    if (!p.loading) p.invalidated.clear();
    p.loading = true;
    const cursor = append ? p.cursor : undefined;
    const asked = this.owner.blocked.mark;
    try {
      const concurrent = (p.concurrent = new Map<string, number | undefined>());
      let reply = await this.list(c, id, valid, cursor);
      check(valid());
      // A global event and a project page have incomparable versions.
      // If both supply the same address, fence the ambiguity with ONE
      // read begun after the conflicting delivery. Other ids and notices
      // arriving during this read must still be applied.
      if (
        (!append || reply.directoryVersion > p.version) &&
        ((this.global && p.buffered.length) || concurrent.size)
      ) {
        const before = new Set(p.buffered);
        const latest = new Map(p.buffered.map((u) => [updateId(u), u]));
        // Equality can eliminate a redundant read but says nothing about
        // which of two different rows came first.
        const conflict = reply.sessions.some((r) => {
          const minimum = concurrent.get(r.sessionId);
          if (minimum !== undefined && reply.directoryVersion < minimum) return true;
          const u = latest.get(r.sessionId);
          const known = p.records.get(r.sessionId);
          const row =
            this.global && u && "session" in u
              ? u.session
              : concurrent.has(r.sessionId)
                ? (known?.row ?? this.owner.snapshot(r.sessionId))
                : undefined;
          return row && JSON.stringify(row) !== JSON.stringify(r);
        });
        if (conflict) {
          concurrent.clear();
          const confirmed = await this.list(c, id, valid, cursor);
          check(valid());
          if (confirmed.directoryVersion >= reply.directoryVersion) reply = confirmed;
        }
        const aligned = new Set(reply.sessions.map((r) => r.sessionId));
        if (this.global)
          p.buffered = p.buffered.filter((u) => !before.has(u) || !aligned.has(updateId(u)));
      }
      this.owner.granted(id);
      const v = reply.directoryVersion;
      if (v >= p.version) {
        if (!append) {
          for (const key of p.rows.keys())
            if (!concurrent.has(key) && (p.records.get(key)?.version ?? -1) <= v)
              p.rows.delete(key);
        }
        for (const r of reply.sessions) {
          const key = r.sessionId;
          if (p.invalidated.has(key) || !this.owner.blocked.readmit(key, asked)) continue;
          const known = p.records.get(key);
          if (
            known &&
            ((known.global && (concurrent.has(key) || (append && v === p.version))) ||
              known.version > v ||
              (known.version === v && (!known.row || known.global)))
          ) {
            if (known.row) this.display(p, known.row);
            continue;
          }
          this.put(p, r, v, false, true);
        }
        p.version = v;
        p.cursor = reply.nextCursor;
      }
      p.concurrent = undefined;
      const updates = p.buffered;
      p.buffered = [];
      p.loading = false;
      for (const update of updates) this.apply(p, update);
      this.owner.changed();
    } catch (e) {
      if (!valid()) {
        if (gen === this.generation && this.projects.size && this.owner.denied(id)) return;
        throw e;
      }
      if (code(e) === -32010) {
        this.owner.deny(id);
        if (this.projects.size) return;
        this.error = e;
        throw e;
      }
      if (append && (code(e) === -32021 || code(e) === -32602)) return this.load(id, false);
      this.failed(e);
      throw e;
    }
  }
  private display(p: Project, r: Row) {
    if (this.owner.blocked.has(r.sessionId)) return;
    if (
      r.parentSessionId !== undefined ||
      (!this.options.includeArchived && r.archivedAt !== undefined)
    )
      p.rows.delete(r.sessionId);
    else p.rows.set(r.sessionId, r);
  }
  private put(p: Project, r: Row, version: number, global = false, fromList = false) {
    if (this.owner.blocked.has(r.sessionId)) return;
    const prior = p.records.get(r.sessionId);
    const ahead = prior?.settingsVersion;
    if (prior?.row && ahead !== undefined && ahead > version) {
      r = { ...r, settings: prior.row.settings, effective: prior.row.effective };
      this.publish(p, r, { version, settingsVersion: ahead, global }, fromList);
    } else this.publish(p, r, { version, global }, fromList);
  }
  private publish(p: Project, r: Row, authority: Authority, fromList = false) {
    const titleWritten = p.records.get(r.sessionId)?.titleWritten;
    p.records.set(r.sessionId, { titleWritten, ...authority, row: r });
    for (const peer of this.owner.peers()) {
      const other = peer.projects.get(p.id);
      if (authority.global && other?.concurrent && !other.concurrent.has(r.sessionId))
        other.concurrent.set(r.sessionId, undefined);
      if (other && (!fromList || peer === this || other.rows.has(r.sessionId)))
        peer.display(other, r);
    }
    this.owner.row(r);
  }
  // An open has no directory version. It can refresh an existing row,
  // but must never insert a session into a page or grant visibility.
  observed(r: Row) {
    const p = this.projects.get(r.projectId);
    const known = p?.records.get(r.sessionId);
    if (!p) return;
    if (!known?.row) {
      if (p.concurrent && !p.concurrent.has(r.sessionId)) p.concurrent.set(r.sessionId, undefined);
      return;
    }
    if (JSON.stringify(known.row) === JSON.stringify(r)) return;
    this.put(p, r, known.settingsVersion ?? known.version, true);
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
    const key = updateId(u);
    const project =
      "session" in u ? u.session.projectId : (this.owner.project(key) ?? this.project(key));
    // Host captureList records every project list delivered on this
    // connection against the global watch, even for a different handle.
    const globalRemoval = this.global && !("session" in u);
    const projects = globalRemoval ? new Map(this.projects) : this.projects;
    if (globalRemoval)
      for (const peer of this.owner.peers())
        for (const [id, p] of peer.projects) projects.set(id, p);
    let lost = globalRemoval;
    for (const [id, p] of projects) {
      if (project && project !== id) continue;
      if (!("session" in u)) {
        const prior = p.records.get(key);
        if (!this.global && u.directoryVersion < (prior?.version ?? p.version)) continue;
        // Removal affects visibility immediately, including while the first
        // list is pending. A later upsert can authorize a fresh open.
        p.records.set(key, {
          version: this.global ? (prior?.version ?? p.version) : u.directoryVersion,
          global: this.global,
        });
        for (const peer of this.owner.peers()) {
          const other = peer.projects.get(id);
          if (!other) continue;
          other.rows.delete(key);
          if (other.loading) {
            other.invalidated.add(key);
            other.buffered = other.buffered.filter((x) => updateId(x) !== key);
          }
        }
        lost = true;
      } else if (p.loading) {
        if (p.buffered.length >= 4096) {
          this.restart();
          return;
        }
        p.buffered.push(u);
      } else this.apply(p, u);
    }
    if (lost) this.owner.removed(key);
    this.owner.changed();
  }
  private apply(p: Project, u: Update) {
    if (!("session" in u)) return;
    const key = u.session.sessionId,
      known = p.records.get(key);
    const floor = known?.version ?? p.version;
    if (this.global && known?.row && known.titleWritten && known.row.title !== u.session.title) {
      void this.confirm(p, key, known, known.version).then(() => this.owner.changed());
      return;
    }
    if (
      !this.global &&
      (u.directoryVersion < floor || (u.directoryVersion === floor && known && !known.row))
    )
      return;
    if (
      this.global &&
      known?.row &&
      known.settingsVersion !== undefined &&
      (JSON.stringify(known.row.settings) !== JSON.stringify(u.session.settings) ||
        JSON.stringify(known.row.effective) !== JSON.stringify(u.session.effective))
    ) {
      // The global sequence cannot tell whether a settings change predates
      // the partial receipt. Keep the proven values until the project replies.
      void this.confirm(p, key, known, known.settingsVersion).then(() => this.owner.changed());
      return;
    }
    this.put(p, u.session, this.global ? floor : u.directoryVersion, this.global);
  }
  private async confirm(p: Project, sessionId: string, prior: Authority, minimum: number) {
    const id = p.id;
    const gen = this.generation;
    const current = () => gen === this.generation && p === this.projects.get(id);
    try {
      // Cursors are sealed to one project version. Start fresh and
      // bound the search to the observed directory plus one page.
      const pages = Math.ceil(p.records.size / 64) + 1;
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < pages; page++) {
        const answer = await this.read(this.owner.connection(), id, cursor, true);
        const known = p.records.get(sessionId);
        // Another confirmation may have replaced the same global row
        // with a comparable project revision while this read was in flight.
        if (
          !current() ||
          !known?.row ||
          (prior !== known && (known.global || known.version >= answer.directoryVersion))
        )
          break;
        const r = answer.sessions.find((s) => s.sessionId === sessionId);
        if (r) {
          if (answer.directoryVersion >= minimum) this.put(p, r, answer.directoryVersion);
          break;
        }
        cursor = answer.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      }
    } catch (e) {
      if (current() && code(e) === -32010) this.owner.deny(id);
      else if (current()) this.error = e;
    }
  }
  async write(sessionId: string, result: Write, handled: Set<string>) {
    for (const [id, p] of this.projects) {
      const prior = p.records.get(sessionId);
      const v = result.directoryVersion;
      if (!prior?.row) {
        const project =
          "session" in result ? result.session.projectId : this.owner.project(sessionId);
        if (p.concurrent && project === id)
          p.concurrent.set(sessionId, Math.max(v, p.concurrent.get(sessionId) ?? -1));
        continue;
      }
      if (handled.has(id) || ("session" in result && result.session.projectId !== id)) continue;
      handled.add(id);
      const floor = "session" in result ? prior.version : (prior.settingsVersion ?? prior.version);
      if ("session" in result) prior.titleWritten = true;
      if (v <= floor) continue;
      if (prior.global) {
        // Replays may predate an unversioned open or global update.
        await this.confirm(p, sessionId, prior, v);
      } else if ("session" in result) this.put(p, result.session, v);
      else {
        this.publish(
          p,
          { ...prior.row, settings: result.settings, effective: result.effective },
          { version: prior.version, settingsVersion: v, global: false },
        );
      }
    }
  }
}
