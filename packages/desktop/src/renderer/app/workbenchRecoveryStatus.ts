// The output-recovery status of a selected work Session is also the
// authorized, fenced place where Main finishes a registration change the user
// already confirmed in a previous process. A v3 open made before that read
// returns would address the replaced identity and be revoked, so the first
// open of a Session on a connection waits for one such read. The feed and the
// recovery controls share it: ordinary Sessions still make a single read.

export type WorkbenchRecoveryFlags = {
  projectId: string | null;
  incomplete: boolean;
  blocked: boolean;
  historicalGap: boolean;
};
type Read = (sessionId: string) => Promise<WorkbenchRecoveryFlags>;

const inflight = new WeakMap<object, Map<string, Promise<WorkbenchRecoveryFlags | undefined>>>();
const finished = new WeakMap<object, Set<string>>();

function group<T>(map: WeakMap<object, T>, key: object, create: () => T): T {
  let value = map.get(key);
  if (!value) map.set(key, (value = create()));
  return value;
}

/**
 * One status read for this connection and Session. A caller that needs a new
 * answer (after a reset notice or a recovery) passes `fresh`. A failed read
 * resolves undefined: it ordered nothing and carries no flags, and opening
 * then meets the Host's own authorization as before.
 */
export function readWorkbenchRecoveryStatus(
  connection: object,
  sessionId: string,
  fresh: boolean,
  read: Read | undefined = window.codeshell.getSessionOutputRecoveryStatus,
): Promise<WorkbenchRecoveryFlags | undefined> {
  const reads = group(inflight, connection, () => new Map());
  const current = reads.get(sessionId);
  if (current && !fresh) return current;
  const next = (read ? read(sessionId) : Promise.resolve(undefined)).then(
    (flags) => flags,
    () => undefined,
  );
  reads.set(sessionId, next);
  void next.then(() => {
    group(finished, connection, () => new Set()).add(sessionId);
    if (reads.get(sessionId) === next) reads.delete(sessionId);
  });
  return next;
}

/** Whether a status read for this Session already completed on this connection. */
export function workbenchRecoveryStatusRead(connection: object, sessionId: string) {
  return finished.get(connection)?.has(sessionId) === true;
}

/**
 * Run `open` once the first status read of this Session on this connection
 * has completed, unless `current` says the selection moved on meanwhile.
 * Returns whether the open had to wait.
 */
export function openAfterRecoveryStatus(
  connection: object,
  sessionId: string,
  current: () => boolean,
  open: () => void,
  read?: Read,
): boolean {
  if (workbenchRecoveryStatusRead(connection, sessionId)) {
    open();
    return false;
  }
  void readWorkbenchRecoveryStatus(connection, sessionId, false, read).then(() => {
    if (current()) open();
  });
  return true;
}

/** For a background reader of the selected Session: the same wait, as a promise. */
export async function afterRecoveryStatus(
  connection: object,
  sessionId: string,
  read?: Read,
): Promise<void> {
  if (!workbenchRecoveryStatusRead(connection, sessionId))
    await readWorkbenchRecoveryStatus(connection, sessionId, false, read);
}
