import type { MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { MimiRecentExternalSession } from "../../../packages/desktop/src/shared/mimi-recent-sessions";

export const ACTIVITY_LIMIT = 30;
export type ActivityRow = {
  key: string;
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  source: "Codex" | "Claude Code" | "CodeShell";
  external?: MimiRecentExternalSession;
};

export function recentActivity(
  sessions: MobileSessionMeta[],
  external: MimiRecentExternalSession[],
  now: number,
): ActivityRow[] {
  const nativeRows = sessions.map((s): ActivityRow => {
    const provider = s.provider || s.model?.split("/")[0];
    return {
      key: "session:" + s.id,
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      source:
        provider === "codex" ? "Codex" : provider === "claude-code" ? "Claude Code" : "CodeShell",
    };
  });
  const externalRows = external.map(
    (s): ActivityRow => ({
      key: s.source + ":" + s.cwd + ":" + s.sessionId,
      id: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.lastActiveAt,
      source: s.source === "codex" ? "Codex" : "Claude Code",
      external: s,
    }),
  );
  return [...nativeRows, ...externalRows]
    .filter((row) => row.updatedAt >= now - 24 * 60 * 60_000)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
    .slice(0, ACTIVITY_LIMIT);
}

/** A message this phone sent to Mimi, shown until her Session displays it. */
export type MimiPendingInput = {
  clientMessageId: string;
  text: string;
  state: "sending" | "delivered" | "failed";
  note?: string;
};

/**
 * Mimi's turns do not stream the owner's message, so the phone keeps its own
 * echo until the Session (after a history read) contains the same input id.
 */
export function unsettledMimiInputs(
  pending: readonly MimiPendingInput[],
  items: ReadonlyArray<{ kind: string; clientMessageId?: string }>,
): MimiPendingInput[] {
  const shown = new Set(
    items.flatMap((item) =>
      item.kind === "user" && item.clientMessageId ? [item.clientMessageId] : [],
    ),
  );
  return pending.filter((input) => !shown.has(input.clientMessageId));
}
