import { lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { listSessionEntries } from "@cjhyy/code-shell-core/internal";
import { sessionListStorage } from "@cjhyy/code-shell-host/session-files";
import type { SessionIndex } from "../session-index.js";

type Filters = Parameters<typeof listSessionEntries>[2];

function rootIdentity(root: string) {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  return stat?.isDirectory() ? stat : undefined;
}

/** The index supplies ordering hints. Live files supply scope, visibility and previews. */
export async function listHubSessionEntries(
  root: string,
  limit: number,
  filters: Filters,
  index?: Pick<SessionIndex, "hubCandidates" | "changed">,
): Promise<ReturnType<typeof listSessionEntries>> {
  const before = rootIdentity(root);
  if (!before) return [];
  const files = sessionListStorage(root);
  const rows = await index?.hubCandidates().catch(() => undefined);
  // Legacy clients may create a directory, let the watcher run and publish state later.
  // A directory-name read covers those writers without opening every state and transcript.
  const names = rows && (await readdir(root, { withFileTypes: true }).catch(() => undefined));
  const current = rootIdentity(root);
  if (!current || current.dev !== before.dev || current.ino !== before.ino) return [];
  if (rows && names && index) {
    const indexed = new Map(rows.map((row) => [row.dir, row]));
    const candidates = names.flatMap((entry) => {
      if (!entry.isDirectory()) return [];
      const hint = indexed.get(entry.name);
      if (hint) return [hint];
      const live = files.candidate(entry.name);
      if (!live) return [];
      // The shared index deliberately excludes panel-task directories.
      if (!entry.name.startsWith("panel-task-")) void index.changed(entry.name).catch(() => {});
      return [live];
    });
    const page = listSessionEntries(root, limit, filters, {
      candidates: () => candidates,
      readState: files.readState,
    });
    let stale = false;
    for (const entry of page) {
      const hint = indexed.get(entry.sessionId);
      if (!hint) continue;
      const live = files.candidate(entry.sessionId);
      if (
        live?.lastActiveAt !== hint.lastActiveAt ||
        live.transcriptExists !== hint.transcriptExists
      ) {
        stale = true;
        void index.changed(entry.sessionId).catch(() => {});
      }
    }
    if (!stale) return page;
  }
  return listSessionEntries(root, limit, filters, files);
}
