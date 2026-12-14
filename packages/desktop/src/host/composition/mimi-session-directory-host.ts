import {
  parseSessionReference,
  sessionSelectorId,
  type SessionDirectoryQuery,
  type SessionDirectoryReader,
  type SessionDirectoryReply,
} from "@cjhyy/code-shell-pet/disclosure";
import type { ListSessions } from "../../shared/disk-session-query.js";
import { isMimiCatalogSession } from "../../main/pet/pet-state-aggregator.js";
import type { MimiSessionDirectoryRead } from "./mimi-session-directory.js";

const PAGE_SIZE = 200;
// Align the Host's candidate band with the disclosed native search budget.
const NATIVE_LIMIT = 501;

type CatalogSession = Awaited<ReturnType<ListSessions>>["sessions"][number];

function visible(row: CatalogSession): boolean {
  return isMimiCatalogSession(row) && row.archivedAt === undefined;
}

async function readNativeCatalog(list: ListSessions, query: SessionDirectoryQuery) {
  const ref = query.action === "describe" ? parseSessionReference(query.session_id) : null;
  if (ref && ref.source !== "codeshell") return [];
  const alias = ref?.id.startsWith("~") ? ref.id.slice(1) : ref?.id;
  if (ref && !ref.id.startsWith("~")) {
    const { sessions } = await list({ sessionId: ref.id, limit: 1 });
    const exact = sessions.find((row) => visible(row) && row.engineSessionId === ref.id);
    if (exact) return [exact];
    if (query.action === "describe" && query.session_id.includes(":")) return [];
  }
  if (ref && !/^session-[a-f0-9]{20}$/u.test(alias ?? "")) return [];

  const rows: CatalogSession[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ limit: PAGE_SIZE, cursor });
    for (const row of page.sessions) {
      if (!visible(row)) continue;
      if (ref) {
        if (sessionSelectorId(row.engineSessionId) === alias) return [row];
      } else {
        rows.push(row);
        if (rows.length >= NATIVE_LIMIT) return rows;
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return rows;
}

/** The workbench's current Host catalog admits native identities before the
 * worker opens transcripts. The worker owns the bounded file reads. */
export function hostedMimiSessionDirectory(
  list: ListSessions,
  read: (input: MimiSessionDirectoryRead) => Promise<SessionDirectoryReply>,
): SessionDirectoryReader {
  return async (query) => {
    const native = await readNativeCatalog(list, query);
    const nativeIds = native.map((row) => row.engineSessionId);
    const result = await read({ query, nativeIds });
    if (result.action === "describe" && result.session?.source === "codeshell") {
      // A native transcript may have been archived or entered deletion while
      // the history worker was reading it. Check the catalog again before reply.
      const { sessions } = await list({ limit: 1, sessionId: result.session.sessionId });
      const id = result.session.sessionId;
      if (!sessions.some((row) => row.engineSessionId === id && visible(row))) {
        return { action: "describe", session: null };
      }
    }
    return result;
  };
}
