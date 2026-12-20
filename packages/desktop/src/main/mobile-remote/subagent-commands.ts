import type { MobileSubagentControl, MobileSubagentSummary } from "@cjhyy/code-shell-core";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-server/mobile-remote";
import type { DiskSessionMeta } from "@cjhyy/code-shell-server/storage";
import { assertDesktopSessionId } from "../session-validation.js";

/**
 * A device may read a child only when the top-level
 * Session it descends from passes the ordinary remote Session authority.
 */

/** Children returned per remote request. */
export const MAX_SUBAGENT_PAGE = 100;
/** Nested children a remote may walk up through to reach the authorized Session. */
const MAX_SUBAGENT_DEPTH = 8;

type SubagentEvent = Extract<
  MobileClientEvent,
  { type: "session.subagents" | "session.subagentTranscript" | "session.subagentControl" }
>;

type ControlAction =
  | { action: "inspect" }
  | { action: "stop"; attempt: string }
  | { action: "guide"; attempt: string; prompt: string };
type ControlResult = {
  control?: MobileSubagentControl | null;
  status?: "queued" | "stopping" | "stale" | "unknown";
};

export interface SubagentCommandDeps {
  /** Only a viewer with a current native selection may control a live child. */
  control?(
    root: string,
    parent: string,
    child: string,
    action: ControlAction,
    assertLineage: () => void,
  ): Promise<ControlResult>;
  /** Throws unless this device may read the top-level Session. */
  authorizeSession(sessionId: string): Promise<{ assertCurrent(): void } | void>;
  /** A Session's parent id; undefined for a top-level Session, null when unknown. */
  parentOf(sessionId: string): string | undefined | null;
  listChildren(
    parentSessionId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<{ sessions: DiskSessionMeta[]; nextCursor?: string | null }>;
  /** Folded transcript as session.history.ok envelopes. */
  readTranscript(sessionId: string): Promise<unknown[]>;
}

export function isSubagentEvent(event: MobileClientEvent): event is SubagentEvent {
  return (
    event.type === "session.subagents" ||
    event.type === "session.subagentTranscript" ||
    event.type === "session.subagentControl"
  );
}

/** Authorize `sessionId` through the top-level Session it belongs to. */
function rootOf(deps: SubagentCommandDeps, sessionId: string): string {
  let current = sessionId;
  for (let depth = 0; depth <= MAX_SUBAGENT_DEPTH; depth++) {
    assertDesktopSessionId(current);
    const parent = deps.parentOf(current);
    if (parent === null) throw new Error("Session not found");
    if (parent === undefined) return current;
    current = parent;
  }
  throw new Error("Subagent nesting is too deep");
}

function summary(child: DiskSessionMeta): MobileSubagentSummary {
  return {
    sessionId: child.engineSessionId,
    title: child.title || child.engineSessionId,
    ...(child.status ? { status: child.status } : {}),
    ...(typeof child.updatedAt === "number" ? { updatedAt: child.updatedAt } : {}),
  };
}

// Only the live worker can issue an attempt. Keep credential lookup separate
// from stop/guide dispatch and the caller's final authorization check.
async function resolveSubagentControl(
  deps: SubagentCommandDeps,
  root: string,
  parent: string,
  child: string,
  assertLineage: () => void,
): Promise<MobileSubagentControl | undefined> {
  try {
    const live = await deps.control?.(root, parent, child, { action: "inspect" }, assertLineage);
    return live?.control ?? undefined;
  } catch {
    return undefined;
  }
}

export async function handleSubagentCommand(
  deps: SubagentCommandDeps,
  event: SubagentEvent,
  reply: (event: MobileServerEvent) => void,
): Promise<void> {
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  if (event.type === "session.subagents") {
    try {
      const root = rootOf(deps, event.sessionId);
      const grant = await deps.authorizeSession(root);
      const page = await deps.listChildren(event.sessionId, event.cursor, MAX_SUBAGENT_PAGE);
      grant?.assertCurrent();
      if (rootOf(deps, event.sessionId) !== root) throw new Error("Session changed");
      reply({
        type: "session.subagents.ok",
        requestId: event.requestId,
        sessionId: event.sessionId,
        agents: page.sessions
          .filter((child) => child.parentSessionId === event.sessionId)
          .slice(0, MAX_SUBAGENT_PAGE)
          .map(summary),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      });
    } catch (error) {
      reply({
        type: "session.subagents.ok",
        requestId: event.requestId,
        sessionId: event.sessionId,
        agents: [],
        error: `读取子代理失败：${message(error)}`,
      });
    }
    return;
  }
  const { requestId, parentSessionId, sessionId } = event;
  const target = { requestId, parentSessionId, sessionId };
  try {
    assertDesktopSessionId(sessionId);
    const root = rootOf(deps, parentSessionId);
    const checkParent = () => {
      if (deps.parentOf(sessionId) !== parentSessionId || rootOf(deps, parentSessionId) !== root)
        throw new Error("not a subagent of this Session");
    };
    checkParent();
    const grant = await deps.authorizeSession(root);
    const assertLineage = () => {
      grant?.assertCurrent();
      checkParent();
    };
    assertLineage();
    if (event.type === "session.subagentControl") {
      const action =
        event.action === "stop"
          ? { action: "stop" as const, attempt: event.attempt }
          : { action: "guide" as const, attempt: event.attempt, prompt: event.prompt };
      const result = await deps.control?.(root, parentSessionId, sessionId, action, assertLineage);
      reply({ type: "session.subagentControl.ok", ...target, status: result?.status ?? "stale" });
      return;
    }
    const [events, control] = await Promise.all([
      deps.readTranscript(sessionId),
      resolveSubagentControl(deps, root, parentSessionId, sessionId, assertLineage),
    ]);
    assertLineage();
    reply({
      type: "session.subagentTranscript.ok",
      ...target,
      events,
      ...(control ? { control } : {}),
    });
  } catch (error) {
    if (event.type === "session.subagentControl") {
      reply({ type: "session.subagentControl.ok", ...target, status: "stale" });
    } else {
      reply({
        type: "session.subagentTranscript.ok",
        ...target,
        events: [],
        error: `读取子代理记录失败：${message(error)}`,
      });
    }
  }
}
