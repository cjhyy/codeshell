import type { SessionInputKey } from "@cjhyy/code-shell-core/session-v2";

type Intent = { key: SessionInputKey; digest: string; draftId?: string };
// Older profiles have the key and digest without a claim ID.
type Attempt = Intent & { claimId?: string };
type Claim = { status: "claimed" | "existing"; attempt: Attempt } | { status: "full" };

export interface SessionInputAttempts {
  get(slot: string): Promise<Attempt | undefined>;
  claim(slot: string, intent: Intent): Promise<Claim>;
  /** Retire only the observed claim, even when another window has since reused the slot. */
  forget(slot: string, attempt: Attempt): Promise<void>;
}

const maxPending = 128;
// The old writer capped the entire v1 store at 128. Keeping its version and
// rows lets a rollback see every protected ID, including claims made here.
const maxStored = 2 * maxPending;

function atCapacity(attempts: Iterable<Attempt>): boolean {
  let stored = 0;
  let pending = 0;
  for (const { claimId } of attempts) {
    if (++stored >= maxStored || (claimId !== undefined && ++pending >= maxPending)) return true;
  }
  return false;
}

export function sameSessionInputKey(a: SessionInputKey, b: SessionInputKey): boolean {
  return (
    a.hostId === b.hostId &&
    a.projectId === b.projectId &&
    a.sessionId === b.sessionId &&
    a.operationId === b.operationId &&
    a.inputId === b.inputId
  );
}

function sameAttempt(current: Attempt | undefined, observed: Attempt): boolean {
  return (
    current !== undefined &&
    current.claimId === observed.claimId &&
    current.digest === observed.digest &&
    sameSessionInputKey(current.key, observed.key)
  );
}

/** Store only scope and a fingerprint in the workbench's persistent profile.
 * The strict transaction commits before the preload can post a write. */
export function persistentSessionInputAttempts(factory: IDBFactory): SessionInputAttempts {
  let database: Promise<IDBDatabase> | undefined;
  async function transact<T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore, finish: (result: T) => void) => void,
  ): Promise<T> {
    database ??= new Promise((resolve, reject) => {
      const request = factory.open("codeshell-session-inputs", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("attempts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("attempts", mode, { durability: "strict" });
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error("Session input storage transaction aborted"));
      work(tx.objectStore("attempts"), (value) => {
        result = value;
      });
    });
  }

  return {
    get: (slot) =>
      transact("readonly", (store, finish) => {
        const request = store.get(slot);
        request.onsuccess = () => finish(request.result);
      }),
    claim: (slot, intent) =>
      transact("readwrite", (store, finish) => {
        const request = store.get(slot);
        request.onsuccess = () => {
          if (request.result) {
            finish({ status: "existing", attempt: request.result });
            return;
          }
          // Count and claim in the same transaction. Old rows remain visible
          // by key but consume none of the current write allowance.
          const records = store.getAll(undefined, maxStored);
          records.onsuccess = () => {
            if (atCapacity(records.result)) {
              finish({ status: "full" });
              return;
            }
            const attempt = { ...intent, claimId: crypto.randomUUID() };
            store.add(attempt, slot);
            finish({ status: "claimed", attempt });
          };
        };
      }),
    forget: (slot, attempt) =>
      transact("readwrite", (store) => {
        const request = store.get(slot);
        request.onsuccess = () => {
          if (sameAttempt(request.result, attempt)) store.delete(slot);
        };
      }),
  };
}

export function memorySessionInputAttempts(
  pending = new Map<string, Attempt>(),
): SessionInputAttempts {
  return {
    get: async (slot) => pending.get(slot),
    claim: async (slot, intent) => {
      const prior = pending.get(slot);
      if (prior) return { status: "existing", attempt: prior };
      if (atCapacity(pending.values())) return { status: "full" };
      const attempt = { ...intent, claimId: crypto.randomUUID() };
      pending.set(slot, attempt);
      return { status: "claimed", attempt };
    },
    forget: async (slot, attempt) => {
      if (sameAttempt(pending.get(slot), attempt)) pending.delete(slot);
    },
  };
}
