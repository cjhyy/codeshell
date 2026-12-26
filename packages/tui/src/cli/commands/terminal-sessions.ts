import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { listSessionEntries } from "@cjhyy/code-shell-core/internal";
import { sessionListStorage } from "@cjhyy/code-shell-host/session-files";

/** Shared by every terminal conversation, including the single "tui-main" of earlier versions. */
const PREFIX = "tui-";

/** A new conversation: one per launch and one per /clear. */
export function newTerminalSessionId(): string {
  return `${PREFIX}${randomUUID()}`;
}

/** The newest terminal conversations. Those of other clients are skipped by name, unopened. */
export function listTerminalSessions(
  sessionsDir: string,
  limit = 20,
): ReturnType<typeof listSessionEntries> {
  const { candidate, readState } = sessionListStorage(sessionsDir);
  return listSessionEntries(
    sessionsDir,
    limit,
    { archived: false },
    {
      candidates: () =>
        readdirSync(sessionsDir)
          .filter((id) => id.startsWith(PREFIX))
          .flatMap((id) => candidate(id) ?? []),
      readState,
    },
  );
}
