import type { PetOpenSessionRequest } from "../../../preload/types";
import type { FocusRecordView } from "@cjhyy/code-shell-pet/browser";
import type { PetWorkItem, PetWorkState } from "../petWorkMap";

/** What opening a record's session needs besides the work map's snapshot. */
export type FocusOpenTarget = Pick<PetOpenSessionRequest, "agentSessionId" | "external">;

/**
 * Where a record's session opens. Null for a CodeShell session that is gone,
 * and for a Claude Code or Codex record stored before records kept the folder.
 */
export function focusOpenTarget(
  record: Pick<FocusRecordView, "session" | "source" | "cwd" | "gone">,
): FocusOpenTarget | null {
  const sessionId = record.session.slice(record.session.indexOf(":") + 1);
  if (record.source === "codeshell") return record.gone ? null : { agentSessionId: sessionId };
  if (!record.cwd) return null;
  return {
    agentSessionId: sessionId,
    external: { cli: record.source, cwd: record.cwd, sessionId },
  };
}

/** Live states worth a word next to a record, by urgency; the rest add nothing. */
const URGENCY: Partial<Record<PetWorkState, number>> = {
  "needs-action": 4,
  failed: 3,
  running: 2,
  queued: 1,
};

/**
 * Each session's most urgent live state in the work map, keyed like Focus
 * records (`codeshell:<id>`, `codex:<id>`). A session the work map does not
 * hold has no state, and its records show none.
 */
export function focusSessionStates(items: readonly PetWorkItem[]): Map<string, PetWorkState> {
  const states = new Map<string, PetWorkState>();
  for (const item of items) {
    const urgency = URGENCY[item.state];
    if (!urgency) continue;
    const key = `${item.external?.cli ?? "codeshell"}:${item.navigation.agentSessionId}`;
    const current = states.get(key);
    if (!current || (URGENCY[current] ?? 0) < urgency) states.set(key, item.state);
  }
  return states;
}
