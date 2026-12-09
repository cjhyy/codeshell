import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type {
  ApprovalLogPage,
  ApprovalLogQuery,
  ApprovalLogRecord,
} from "../../shared/approval-log";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";

ensureMiniDom();
const { useApprovalLog, APPROVAL_LOG_PAGE_SIZE } = await import("./useApprovalLog");

function record(index: number, patch: Partial<ApprovalLogRecord> = {}): ApprovalLogRecord {
  return {
    id: `record-${String(index).padStart(3, "0")}`,
    at: 1_800_000_000_000 - index * 1_000,
    result: index % 2 ? "denied" : "approved",
    via: { kind: index % 3 ? "desktop" : "phone" },
    toolName: "Bash",
    summary: `command-${index}`,
    ...patch,
  } as ApprovalLogRecord;
}

/** The Host's list: newest first, filtered, paged by a cursor. */
function host(records: ApprovalLogRecord[]) {
  const calls: ApprovalLogQuery[] = [];
  let fail: Error | undefined;
  let hold: Promise<void> | undefined;
  const list = async (query: ApprovalLogQuery = {}): Promise<ApprovalLogPage> => {
    calls.push(query);
    if (hold) await hold;
    if (fail) throw fail;
    const matching = records
      .filter((row) => !query.via || row.via.kind === query.via)
      .filter((row) => !query.result || row.result === query.result)
      .filter(
        (row) =>
          !query.before ||
          row.at < query.before.at ||
          (row.at === query.before.at && row.id < query.before.id),
      );
    const page = matching.slice(0, query.limit ?? 100);
    const last = page.at(-1);
    return {
      records: page,
      ...(last && matching.length > page.length ? { next: { at: last.at, id: last.id } } : {}),
      unreadable: 3,
    };
  };
  return {
    calls,
    records,
    list,
    failWith(error?: Error) {
      fail = error;
    },
    holdWith(promise?: Promise<void>) {
      hold = promise;
    },
  };
}

let bridgeBefore: PropertyDescriptor | undefined;
let log: ReturnType<typeof host>;
let hook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useApprovalLog>>>> | undefined;
beforeEach(() => {
  ensureMiniDom();
  bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  log = host(Array.from({ length: 120 }, (_, index) => record(index)));
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { approvalLog: { list: (query?: ApprovalLogQuery) => log.list(query) } },
  });
});
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
  else Reflect.deleteProperty(window, "codeshell");
});

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await flushMicrotasks();
  });
}

async function mount(
  filters: Parameters<typeof useApprovalLog>[0] = {},
  options?: Parameters<typeof useApprovalLog>[1],
) {
  let current = filters;
  hook = await renderHook(() => useApprovalLog(current, options));
  await settle();
  return {
    setFilters: async (next: typeof filters) => {
      current = next;
      await hook!.rerender();
      await settle();
    },
  };
}

describe("reading the approval log", () => {
  test("the first page holds 50 records and more come after the Host's cursor", async () => {
    await mount();
    expect(APPROVAL_LOG_PAGE_SIZE).toBe(50);
    expect(log.calls).toEqual([{ limit: 50 }]);
    expect(hook!.result.current.status).toBe("ready");
    expect(hook!.result.current.records.map((row) => row.id)).toEqual(
      log.records.slice(0, 50).map((row) => row.id),
    );
    expect(hook!.result.current.unreadable).toBe(3);
    expect(hook!.result.current.more).toBe(true);
    await act(async () => hook!.result.current.loadMore());
    await settle();
    expect(log.calls[1]).toEqual({
      limit: 50,
      before: { at: log.records[49].at, id: log.records[49].id },
    });
    await act(async () => hook!.result.current.loadMore());
    await settle();
    expect(hook!.result.current.records).toEqual(log.records);
    expect(hook!.result.current.more).toBe(false);
  });

  test("filters go to the Host, and changing one starts again from the first page", async () => {
    const { setFilters } = await mount({ result: "denied" });
    expect(log.calls).toEqual([{ limit: 50, result: "denied" }]);
    expect(hook!.result.current.records.every((row) => row.result === "denied")).toBe(true);
    await act(async () => hook!.result.current.loadMore());
    await settle();
    await setFilters({ result: "denied", via: "phone" });
    expect(log.calls.at(-1)).toEqual({ limit: 50, result: "denied", via: "phone" });
    expect(
      hook!.result.current.records.every(
        (row) => row.result === "denied" && row.via.kind === "phone",
      ),
    ).toBe(true);
  });

  test("a refresh keeps what was loaded and picks up new records at the top", async () => {
    await mount();
    await act(async () => hook!.result.current.loadMore());
    await settle();
    log.records.unshift(record(-1, { id: "newest", at: 1_900_000_000_000 }));
    await act(async () => hook!.result.current.refresh());
    await settle();
    expect(log.calls.at(-1)).toEqual({ limit: 100 });
    expect(hook!.result.current.records[0].id).toBe("newest");
    expect(hook!.result.current.records).toHaveLength(100);
  });

  test("the window gaining focus reads again; nothing else does", async () => {
    await mount();
    await settle(60);
    expect(log.calls).toHaveLength(1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    await settle();
    expect(log.calls).toHaveLength(2);
    await hook!.unmount();
    hook = undefined;
    window.dispatchEvent(new Event("focus"));
    await settle(30);
    expect(log.calls).toHaveLength(2);
  });

  test("after a decision it reads at once and once more a moment later", async () => {
    await mount({}, { settleMs: 40 });
    await act(async () => hook!.result.current.settle());
    await settle();
    expect(log.calls).toHaveLength(2);
    // Another decision before the delayed read moves it, rather than adding one.
    await act(async () => hook!.result.current.settle());
    await settle();
    expect(log.calls).toHaveLength(3);
    await settle(80);
    expect(log.calls).toHaveLength(4);
    await settle(80);
    expect(log.calls).toHaveLength(4);
  });

  test("a failed read can be retried and keeps what was already shown", async () => {
    log.failWith(new Error("Desktop Host reconnecting (-32011)"));
    await mount();
    expect(hook!.result.current.status).toBe("failed");
    expect(hook!.result.current.error).toBe("Desktop Host reconnecting (-32011)");
    log.failWith();
    await act(async () => hook!.result.current.refresh());
    await settle();
    expect(hook!.result.current.status).toBe("ready");
    expect(hook!.result.current.records).toHaveLength(50);
    log.failWith(new Error("offline"));
    await act(async () => hook!.result.current.refresh());
    await settle();
    expect(hook!.result.current.status).toBe("failed");
    expect(hook!.result.current.records).toHaveLength(50);
  });

  test("an older read that finishes late never replaces a newer one", async () => {
    const { setFilters } = await mount();
    let release!: () => void;
    log.holdWith(new Promise<void>((resolve) => (release = resolve)));
    await act(async () => hook!.result.current.refresh());
    log.holdWith();
    await setFilters({ via: "phone" });
    const phoneOnly = hook!.result.current.records.map((row) => row.id);
    expect(phoneOnly.length).toBeGreaterThan(0);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await settle();
    expect(hook!.result.current.records.map((row) => row.id)).toEqual(phoneOnly);
  });

  test("a further page that answers after the filters changed is not added", async () => {
    const { setFilters } = await mount();
    let release!: () => void;
    log.holdWith(new Promise<void>((resolve) => (release = resolve)));
    await act(async () => hook!.result.current.loadMore());
    log.holdWith();
    await setFilters({ result: "denied" });
    const denied = hook!.result.current.records.map((row) => row.id);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await settle();
    expect(hook!.result.current.records.map((row) => row.id)).toEqual(denied);
    expect(hook!.result.current.records.every((row) => row.result === "denied")).toBe(true);
  });

  test("a refresh asks for at most 500, the most the Host's list gives", async () => {
    log.records.push(...Array.from({ length: 480 }, (_, index) => record(120 + index)));
    await mount();
    for (let page = 0; page < 11; page++) {
      await act(async () => hook!.result.current.loadMore());
      await settle();
    }
    expect(hook!.result.current.records).toHaveLength(600);
    await act(async () => hook!.result.current.refresh());
    await settle();
    expect(log.calls.at(-1)).toEqual({ limit: 500 });
  });

  test("a refresh while a further page loads reads that page with the rest", async () => {
    await mount();
    let release!: () => void;
    log.holdWith(new Promise<void>((resolve) => (release = resolve)));
    await act(async () => hook!.result.current.loadMore());
    expect(hook!.result.current.loadingMore).toBe(true);
    log.holdWith();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    await settle();
    expect(log.calls.at(-1)).toEqual({ limit: 100 });
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await settle();
    expect(hook!.result.current.records.map((row) => row.id)).toEqual(
      log.records.slice(0, 100).map((row) => row.id),
    );
    expect(hook!.result.current.loadingMore).toBe(false);
  });

  test("asking for more while a refresh reads keeps what the refresh finds", async () => {
    await mount();
    log.records.unshift(record(-1, { id: "newest", at: 1_900_000_000_000 }));
    let release!: () => void;
    log.holdWith(new Promise<void>((resolve) => (release = resolve)));
    await act(async () => hook!.result.current.refresh());
    log.holdWith();
    await act(async () => hook!.result.current.loadMore());
    await settle();
    expect(log.calls.at(-1)).toEqual({ limit: 100 });
    const shown = hook!.result.current.records.map((row) => row.id);
    expect(shown).toEqual(log.records.slice(0, 100).map((row) => row.id));
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await settle();
    expect(hook!.result.current.records.map((row) => row.id)).toEqual(shown);
    // With nothing being refreshed, the next page follows the cursor again.
    await act(async () => hook!.result.current.loadMore());
    await settle();
    expect(log.calls.at(-1)).toEqual({
      limit: 50,
      before: { at: log.records[99].at, id: log.records[99].id },
    });
  });

  test("the window's one-time preparation finishes before the first read, and only once", async () => {
    let prepared = 0;
    let finish!: () => void;
    const prepare = () => {
      prepared++;
      return new Promise<void>((resolve) => (finish = resolve));
    };
    await mount({}, { prepare });
    expect(log.calls).toEqual([]);
    await act(async () => finish());
    await settle();
    expect(log.calls).toEqual([{ limit: 50 }]);
    await act(async () => hook!.result.current.refresh());
    await settle();
    expect([prepared, log.calls.length]).toEqual([1, 2]);
  });

  test("a preparation that fails does not keep the log from being read", async () => {
    await mount(
      {},
      {
        prepare: () => {
          throw new Error("import failed");
        },
      },
    );
    expect(log.calls).toEqual([{ limit: 50 }]);
    expect(hook!.result.current.status).toBe("ready");
  });

  test("without the log bridge the page shows a read failure instead of throwing", async () => {
    Object.defineProperty(window, "codeshell", { configurable: true, value: {} });
    await mount();
    expect(hook!.result.current.status).toBe("failed");
  });
});
