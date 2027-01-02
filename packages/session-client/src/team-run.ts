import type { SessionDirectoryEntry, TeamRunView } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "./index.js";

/** undefined: not read yet. null: the Host has no verifiable record of this team. */
export type KnownTeamRun = TeamRunView | null | undefined;
type Entry = { projectId: string; sessionId: string; teamId: string; run: TeamRunView | null };

/** The last record of each team on the current access binding. Transport loss keeps it. */
export class TeamRuns {
  private readonly entries = new Map<string, Entry>();

  get({ sessionId, projectId, team }: SessionDirectoryEntry): KnownTeamRun {
    const entry = this.entries.get(sessionId);
    if (entry?.projectId === projectId && entry.teamId === team?.id) return entry.run;
  }

  /** Whether there is something new to show. An equal answer keeps its identity. */
  set(row: SessionDirectoryEntry, run: TeamRunView | null): boolean {
    const known = this.get(row);
    // Two reads can finish out of order, and a team's version never goes back.
    if (known && run && run.version < known.version) return false;
    if (known !== undefined && JSON.stringify(known) === JSON.stringify(run)) return false;
    const { sessionId, projectId, team } = row;
    this.entries.set(sessionId, { sessionId, projectId, teamId: team!.id, run });
    return true;
  }

  retire(lost: (entry: { projectId: string; sessionId: string }) => boolean) {
    for (const [id, entry] of this.entries) if (lost(entry)) this.entries.delete(id);
  }
}

/**
 * Follows the record of one team. It starts with the value this client
 * already has, reads again on directory updates, and keeps the last value when
 * a read fails. Losing access to the lead takes the value away.
 */
export class TeamRunWatch {
  private closed = false;
  private dirty = false;
  private reading?: Promise<void>;
  private shown: KnownTeamRun;
  private port: SessionClient["hello"];
  private readonly epoch: symbol;
  private readonly stop: () => void;

  constructor(
    private readonly client: SessionClient,
    /** The lead's directory row. */
    readonly row: SessionDirectoryEntry,
    private readonly changed: (run: KnownTeamRun) => void,
  ) {
    this.epoch = client.authorityEpoch;
    this.port = client.hello;
    this.shown = client.knownTeamRun(row);
    const updates = client.observeTeam(row, () => void this.refresh());
    const state = client.observe(() => this.sync());
    this.stop = () => {
      updates();
      state();
    };
    void this.refresh();
  }

  get state(): KnownTeamRun {
    return this.shown;
  }

  private sync() {
    if (this.closed) return;
    // Another account or Host: this row means nothing there.
    const foreign = this.client.authorityEpoch !== this.epoch;
    const next = foreign ? undefined : this.client.knownTeamRun(this.row);
    if (foreign) this.close();
    if (next !== this.shown) this.changed((this.shown = next));
    if (this.closed || this.port === this.client.hello) return;
    this.port = this.client.hello;
    if (this.port) void this.refresh();
  }

  /** Never rejects. Calls during a read are answered by one more read. */
  refresh(): Promise<void> {
    if (this.closed || !this.client.hello) return Promise.resolve();
    this.dirty = true;
    return (this.reading ??= (async () => {
      while (this.dirty && !this.closed && this.client.hello) {
        this.dirty = false;
        await this.client.teamRun(this.row).catch(() => {});
      }
    })().finally(() => {
      this.reading = undefined;
    }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stop();
  }
}
