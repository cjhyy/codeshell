import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-server/mobile-remote";
import { assertDesktopSessionId } from "../session-validation.js";

/** Nested children a remote may walk up through to reach the authorized Session. */
const MAX_SUBAGENT_DEPTH = 8;

type SubagentEvent = Extract<MobileClientEvent, { type: "session.subagentControl" }>;

type ControlAction =
  | { action: "stop"; attempt: string }
  | { action: "guide"; attempt: string; prompt: string };
type ControlResult = {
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
}

export function isSubagentEvent(event: MobileClientEvent): event is SubagentEvent {
  return event.type === "session.subagentControl";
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

export async function handleSubagentCommand(
  deps: SubagentCommandDeps,
  event: SubagentEvent,
  reply: (event: MobileServerEvent) => void,
): Promise<void> {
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
    const action =
      event.action === "stop"
        ? { action: "stop" as const, attempt: event.attempt }
        : { action: "guide" as const, attempt: event.attempt, prompt: event.prompt };
    const result = await deps.control?.(root, parentSessionId, sessionId, action, assertLineage);
    reply({ type: "session.subagentControl.ok", ...target, status: result?.status ?? "stale" });
  } catch {
    reply({ type: "session.subagentControl.ok", ...target, status: "stale" });
  }
}
