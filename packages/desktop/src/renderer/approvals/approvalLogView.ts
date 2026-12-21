import type { ApprovalLogRecord } from "../../shared/approval-log";
import type { SessionIndex } from "../../shared/workbench-session";
import type { ImGatewayChannel } from "../../preload/types";
import { IM_GATEWAY_CHANNEL_NAMES } from "../imGatewayChannels";
import { projectLabel, type TrackedProject } from "../projects";

/** How a record's session reads on this window, looked up when the page is shown. */
export type ApprovalLogSessionView =
  | {
      kind: "found";
      sessionId: string;
      title: string;
      /** Null: a conversation outside any project. */
      projectId: string | null;
      projectLabel?: string;
      archived: boolean;
    }
  /** An external session the window does not list, named by its working folder. */
  | { kind: "folder"; sessionId: string; shortId: string; name: string; path: string }
  /** Deleted, or decided on another computer: only its id is known. */
  | { kind: "missing"; sessionId: string; shortId: string };

const NO_PROJECT = "__no_repo__";

export function shortSessionId(id: string): string {
  return id.slice(0, 8);
}

/** The last segment of a path, POSIX or Windows, ignoring trailing separators. */
export function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return path;
  return trimmed.split(/[\\/]/).at(-1) || trimmed;
}

/** The name people know an IM channel by; an id the window does not know is shown as it is. */
export function imChannelName(channel: string | undefined): string | undefined {
  if (!channel) return undefined;
  return Object.hasOwn(IM_GATEWAY_CHANNEL_NAMES, channel)
    ? IM_GATEWAY_CHANNEL_NAMES[channel as ImGatewayChannel]
    : channel;
}

/**
 * The session as this window's own catalog names it. The log keeps only the
 * engine session id (external Claude Code / Codex sessions use the same id in
 * the catalog); what the catalog does not have is not guessed.
 */
export function approvalLogSession(
  record: Pick<ApprovalLogRecord, "sessionId" | "runtime" | "cwd">,
  indices: Record<string, SessionIndex>,
  projects: readonly TrackedProject[],
): ApprovalLogSessionView | undefined {
  const { sessionId } = record;
  if (!sessionId) return undefined;
  for (const [key, index] of Object.entries(indices)) {
    const session = index.sessions.find(
      (candidate) => candidate.engineSessionId === sessionId || candidate.id === sessionId,
    );
    if (!session) continue;
    const projectId = key === NO_PROJECT ? null : key;
    const project = projectId
      ? projects.find((candidate) => candidate.id === projectId)
      : undefined;
    const label = project ? projectLabel(project) : index.deletedProjectLabel;
    return {
      kind: "found",
      sessionId,
      title: session.title,
      projectId,
      ...(projectId && label ? { projectLabel: label } : {}),
      archived: session.archived === true,
    };
  }
  if (record.runtime && record.cwd)
    return {
      kind: "folder",
      sessionId,
      shortId: shortSessionId(sessionId),
      name: folderName(record.cwd),
      path: record.cwd,
    };
  return { kind: "missing", sessionId, shortId: shortSessionId(sessionId) };
}

/**
 * The page's search over what it has loaded. `query` is already trimmed and
 * lower-cased; `shown` holds the names the row displays (session title,
 * project, labels), so a person can find a record by what they read.
 */
export function approvalLogMatches(
  record: ApprovalLogRecord,
  query: string,
  shown: readonly (string | undefined)[] = [],
): boolean {
  if (!query) return true;
  const { via } = record;
  const values = [
    record.toolName,
    record.summary,
    record.reason,
    record.answer,
    record.sessionId,
    record.requestId,
    record.cwd,
    via.kind === "phone" ? via.device : undefined,
    via.kind === "im" ? via.channel : undefined,
    via.kind === "im" ? imChannelName(via.channel) : undefined,
    ...shown,
  ];
  return values.some((value) => value?.toLocaleLowerCase().includes(query));
}
