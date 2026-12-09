import { describe, expect, test } from "bun:test";
import {
  LEGACY_APPROVAL_HISTORY_KEY,
  LEGACY_APPROVAL_IMPORT_LIMIT,
  legacyApprovalImporter,
} from "./legacyApprovalImport";

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

function entry(at: number) {
  return {
    decision: "approve",
    at,
    envelope: { sessionId: "s", requestId: `r-${at}`, request: { toolName: "Bash", args: {} } },
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("bringing the window's former approval history into the log", () => {
  test("sends the newest entries, at most 1000, and removes the key once the Host has them", async () => {
    expect(LEGACY_APPROVAL_HISTORY_KEY).toBe("codeshell.approvalHistory.v1");
    expect(LEGACY_APPROVAL_IMPORT_LIMIT).toBe(1000);
    const history = Array.from({ length: 1005 }, (_, index) => entry(index + 1));
    const store = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: JSON.stringify(history) });
    const sent: unknown[][] = [];
    const run = legacyApprovalImporter({
      storage: () => store,
      send: async (entries) => {
        sent.push(entries);
        // The key stays until the Host has answered.
        expect(store.values.has(LEGACY_APPROVAL_HISTORY_KEY)).toBe(true);
      },
    });
    await run();
    expect(sent).toEqual([history.slice(-1000)]);
    expect(store.values.has(LEGACY_APPROVAL_HISTORY_KEY)).toBe(false);
  });

  test("runs once per process, however often and however concurrently it is asked", async () => {
    const store = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: JSON.stringify([entry(1)]) });
    const gate = deferred();
    let sends = 0;
    const run = legacyApprovalImporter({
      storage: () => store,
      send: async () => {
        sends++;
        await gate.promise;
      },
    });
    const first = run();
    const second = run();
    expect(second).toBe(first);
    gate.resolve();
    await Promise.all([first, second]);
    await run();
    expect(sends).toBe(1);
  });

  test("a failed import keeps the key, is not retried in this process, and succeeds in the next", async () => {
    const raw = JSON.stringify([entry(1), entry(2)]);
    const store = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: raw });
    const failures: unknown[] = [];
    let sends = 0;
    const failing = legacyApprovalImporter({
      storage: () => store,
      send: async () => {
        sends++;
        throw new Error("Approval history import was not sent: Host is unavailable. (-32011)");
      },
      failed: (error) => failures.push(error),
    });
    await failing();
    await failing();
    expect(sends).toBe(1);
    expect(store.values.get(LEGACY_APPROVAL_HISTORY_KEY)).toBe(raw);
    expect(failures).toHaveLength(1);
    // The next launch is a new process: it tries again, and the Host ignores what it already has.
    const next = legacyApprovalImporter({ storage: () => store, send: async () => {} });
    await next();
    expect(store.values.has(LEGACY_APPROVAL_HISTORY_KEY)).toBe(false);
  });

  test("history that cannot be read is left exactly as it is, and nothing is sent", async () => {
    for (const raw of ["{not json", '{"decision":"approve"}', '"text"', "null", "42"]) {
      const store = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: raw });
      let sends = 0;
      await legacyApprovalImporter({ storage: () => store, send: async () => void sends++ })();
      expect([sends, store.values.get(LEGACY_APPROVAL_HISTORY_KEY)]).toEqual([0, raw]);
    }
  });

  test("an empty history is removed without a call; no history or no storage sends nothing", async () => {
    let sends = 0;
    const send = async () => void sends++;
    const empty = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: "[]" });
    await legacyApprovalImporter({ storage: () => empty, send })();
    expect(empty.values.has(LEGACY_APPROVAL_HISTORY_KEY)).toBe(false);
    await legacyApprovalImporter({ storage: () => storage(), send })();
    await legacyApprovalImporter({ storage: () => undefined, send })();
    await legacyApprovalImporter({
      storage: () => {
        throw new Error("SecurityError: localStorage is not available");
      },
      send,
    })();
    expect(sends).toBe(0);
  });

  test("history that changed while it was being sent is kept for the next launch", async () => {
    const store = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: JSON.stringify([entry(1)]) });
    const changed = JSON.stringify([entry(1), entry(2)]);
    await legacyApprovalImporter({
      storage: () => store,
      send: async () => {
        store.values.set(LEGACY_APPROVAL_HISTORY_KEY, changed);
      },
    })();
    expect(store.values.get(LEGACY_APPROVAL_HISTORY_KEY)).toBe(changed);
  });

  test("a send that throws before returning a promise is a failure like any other", async () => {
    const raw = JSON.stringify([entry(1)]);
    const store = storage({ [LEGACY_APPROVAL_HISTORY_KEY]: raw });
    const failures: unknown[] = [];
    await legacyApprovalImporter({
      storage: () => store,
      send: () => {
        throw new TypeError("window.codeshell.approvalLog is undefined");
      },
      failed: (error) => failures.push(error),
    })();
    expect(store.values.get(LEGACY_APPROVAL_HISTORY_KEY)).toBe(raw);
    expect(failures).toHaveLength(1);
  });
});
