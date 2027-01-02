import type { SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { historyBridge, type HistorySeed } from "../../../scripts/history-page-fixture";
import { installDesktopSessions } from "../session-connection";
import { workbenchDirectory } from "../workbenchDirectory";
import { NO_REPO_KEY } from "../transcripts";

type QueuedEntry = SessionV3Result<"session-v2/sessions/queue">["items"][number];

const seededRows = (): HistorySeed[] =>
  Object.entries(workbenchDirectory.snapshot()).flatMap(([key, index]) =>
    index.sessions
      .filter((row) => !row.pendingFirstRun)
      .map(({ id, title, updatedAt }) => ({
        id,
        title,
        updatedAt,
        ...(key !== NO_REPO_KEY && { projectId: key }),
      })),
  );

/**
 * The window's own Session connection, as preload always provides it. Commands
 * a test sends through `window.codeshell.run` stay the test's; everything else
 * goes through the real Session Client to this Host.
 */
export async function connectDesktopSessions(
  options: Partial<Parameters<typeof historyBridge>[0]> = {},
) {
  const queues = new Map<string, QueuedEntry[]>();
  const versions = new Map<string, number>();
  const waiting = (sessionId: string) => queues.get(sessionId) ?? [];
  /** The rows a test names, or else every registered Session it has seeded. */
  const rows = (): HistorySeed[] =>
    (options.rows?.() ?? seededRows()).map((row) => ({
      ...row,
      projectId: row.projectId ?? host.bridge.unassignedProject,
    }));
  const host: ReturnType<typeof historyBridge> = historyBridge({
    // The Host's queue: one entry per input, kept until a test takes it.
    queue({ hostId, sessionId, action }) {
      const items = waiting(sessionId).slice();
      if (action.kind === "enqueue" && !items.some((i) => i.inputId === action.item.inputId))
        items.push({ ...action.item, mine: true, createdAt: 1, status: "queued" });
      if (action.kind === "cancel")
        items.splice(0, items.length, ...items.filter((i) => i.id !== action.id));
      queues.set(sessionId, items);
      versions.set(sessionId, (versions.get(sessionId) ?? 0) + (action.kind === "read" ? 0 : 1));
      const version = versions.get(sessionId)!;
      return { hostId, sessionId, generation: "g", version, paused: false, items };
    },
    createDraftId: () => crypto.randomUUID(),
    ...options,
    rows: () => rows(),
  });
  Object.assign(window.codeshell, { sessionV3: host.bridge });
  const shell = installDesktopSessions(
    host.bridge,
    Object.assign(new EventTarget(), { hidden: false }) as never,
  );
  await shell.ready();
  /** What the workbench does once it has listed the Host's Sessions. */
  const list = () =>
    workbenchDirectory.publish(
      rows().map((row) => host.row(row)),
      host.bridge.unassignedProject,
      [host.bridge.unassignedProject, ...new Set(rows().map((row) => row.projectId!))],
      (id) => shell.client.isRevoked(id),
      shell.client.hello!,
    );
  return {
    ...host,
    client: shell.client,
    list,
    waiting,
    dispose() {
      shell.dispose();
      workbenchDirectory.disconnect();
    },
  };
}

/** Let requests to the Host above, each a few promises deep, come back. */
export const hostAnswers = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
