import type {
  MimiRecentExternalSession,
  MimiRecentSessionsSnapshot,
  MimiRecentSummarySource,
} from "../../shared/mimi-recent-sessions";
import { recentRangeStart } from "../../shared/mimi-recent-sessions";
import type { PetWorkItem } from "./petWorkMap";

export type RecentSource = MimiRecentSummarySource;
export const RECENT_SOURCES: readonly RecentSource[] = ["codeshell", "claude", "codex"];
export type RecentGrouping = "time" | "project";

export interface RecentRow {
  id: string;
  source: RecentSource;
  title: string;
  project?: string;
  lastActiveAt: number;
  /** CodeShell rows: the work item; drives navigation, state label and archive. */
  item?: PetWorkItem;
  /** Mimi dispatched this session. */
  mimi?: boolean;
  /** Claude Code / Codex rows. */
  external?: MimiRecentExternalSession;
}

export type RecentDay = "today" | "yesterday" | "earlier";

export interface RecentGroup {
  key: string;
  /** Set for time grouping. */
  day?: RecentDay;
  /** The project label for project grouping. */
  label: string;
  rows: RecentRow[];
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Local midnight: only the 今天 / 昨天 / 更早 group headings use calendar days. */
function startOfDay(at: number): number {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export { recentRangeStart };

/** CodeShell sessions from the work map. Decision rows duplicate their session and are skipped. */
export function codeshellRecentRows(
  items: readonly PetWorkItem[],
  since: number,
  mimiSessionIds?: ReadonlySet<string>,
): RecentRow[] {
  const rows: RecentRow[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const id = item.navigation.agentSessionId;
    if (item.navigation.requestId || item.external || seen.has(id) || item.lastActivityAt < since)
      continue;
    seen.add(id);
    rows.push({
      id: `codeshell:${id}`,
      source: "codeshell",
      title: item.title,
      ...(item.workspace ? { project: item.workspace } : {}),
      lastActiveAt: item.lastActivityAt,
      item,
      ...(mimiSessionIds?.has(id) ? { mimi: true } : {}),
    });
  }
  return rows;
}

export function externalRecentRows(snapshot: MimiRecentSessionsSnapshot | null): RecentRow[] {
  return (snapshot?.sessions ?? []).map((session) => ({
    id: `${session.source}:${session.sessionId}`,
    source: session.source,
    title: session.title,
    project: basename(session.cwd),
    lastActiveAt: session.lastActiveAt,
    external: session,
  }));
}

function searchable(row: RecentRow): string {
  return [row.title, row.project, row.item?.detail, row.external?.latest?.text, row.external?.cwd]
    .filter(Boolean)
    .join("\n")
    .toLocaleLowerCase();
}

export function filterRecentRows(
  rows: readonly RecentRow[],
  options: { sources: ReadonlySet<RecentSource>; query: string },
): RecentRow[] {
  const query = options.query.trim().toLocaleLowerCase();
  return rows
    .filter((row) => options.sources.has(row.source))
    .filter((row) => !query || searchable(row).includes(query))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id.localeCompare(b.id));
}

export function groupRecentRows(
  rows: readonly RecentRow[],
  grouping: RecentGrouping,
  now: number,
): RecentGroup[] {
  const groups = new Map<string, RecentGroup>();
  const today = startOfDay(now);
  const yesterday = today - 24 * 60 * 60_000;
  for (const row of rows) {
    const day: RecentDay =
      row.lastActiveAt >= today ? "today" : row.lastActiveAt >= yesterday ? "yesterday" : "earlier";
    const key = grouping === "project" ? `project:${row.project ?? ""}` : day;
    const group = groups.get(key) ?? {
      key,
      ...(grouping === "time" ? { day } : {}),
      label: grouping === "project" ? (row.project ?? "") : "",
      rows: [],
    };
    group.rows.push(row);
    groups.set(key, group);
  }
  // Rows arrive newest first, so groups keep the order of their newest row.
  return [...groups.values()];
}
