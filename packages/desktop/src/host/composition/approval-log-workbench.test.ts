import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidParams, WorkerCommandError } from "../../main/desktop-host/server.js";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import type { ApprovalLogEntry } from "../../shared/approval-log.js";
import { appendApprovalLog, runApprovalLog } from "./approval-log.js";
import { approvalLogWorkbench } from "./approval-log-workbench.js";

const roots: string[] = [];
function sessionsRoot() {
  const parent = mkdtempSync(join(tmpdir(), "approval-log-workbench-"));
  roots.push(parent);
  const root = join(parent, "sessions");
  mkdirSync(root);
  return root;
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

const permit = () => new Int32Array(new SharedArrayBuffer(4));
function entry(patch: Partial<ApprovalLogEntry> = {}): ApprovalLogEntry {
  return {
    at: Date.now() - 1_000,
    result: "approved",
    via: { kind: "desktop" },
    sessionId: "session-1",
    toolName: "Bash",
    summary: "git status",
    ...patch,
  };
}
function context(): HostRequestContext & { current: boolean } {
  const ctx = {
    current: true,
    documentSignal: new AbortController().signal,
    identity: { webContentsId: 7, frameToken: "doc", frameGeneration: 1, windowKind: "workbench" },
    assertCurrent() {
      if (!ctx.current) throw new Error("revoked");
    },
  };
  return ctx as unknown as HostRequestContext & { current: boolean };
}
/** The storage thread as the Host reaches it: each command runs on a real sessions root. */
function storageOn(root: string, seen: unknown[][] = []) {
  return Promise.resolve({
    request: async <T>(command: string, payload?: unknown) => {
      seen.push([command, payload]);
      return runApprovalLog(root, command as never, payload) as T;
    },
  });
}
function methods(storage: ReturnType<typeof storageOn>) {
  return new Map(approvalLogWorkbench(storage, () => ({ permit: permit(), release() {} })));
}

describe("the approvals page's reads of the log", () => {
  test("a page goes to the storage thread's list, newest first, filtered there", async () => {
    const root = sessionsRoot();
    const now = Date.now();
    appendApprovalLog(
      root,
      {
        records: [
          entry({ at: now - 3_000 }),
          entry({ at: now - 2_000, result: "denied", via: { kind: "phone", device: "Pad" } }),
          entry({ at: now - 1_000, via: { kind: "im", channel: "wechat" } }),
        ],
      },
      permit(),
    );
    const seen: unknown[][] = [];
    const read = methods(storageOn(root, seen)).get("approvals/log")!;
    const all = (await read.run(context(), {})) as { records: ApprovalLogEntry[] };
    expect(all.records.map((record) => record.at)).toEqual([now - 1_000, now - 2_000, now - 3_000]);
    const denied = (await read.run(context(), { result: "denied", limit: 50 })) as {
      records: ApprovalLogEntry[];
      unreadable: number;
    };
    expect(denied.records.map((record) => record.via)).toEqual([{ kind: "phone", device: "Pad" }]);
    expect(denied.unreadable).toBe(0);
    expect(seen.at(-1)).toEqual(["approvalLog/list", { input: { result: "denied", limit: 50 } }]);
  });

  test("continues after a cursor and filters by where the person decided", async () => {
    const root = sessionsRoot();
    const now = Date.now();
    appendApprovalLog(
      root,
      { records: [1, 2, 3].map((n) => entry({ at: now - n * 1_000 })) },
      permit(),
    );
    appendApprovalLog(root, { records: [entry({ via: { kind: "im" } })] }, permit());
    const read = methods(storageOn(root)).get("approvals/log")!;
    const first = (await read.run(context(), { via: "desktop", limit: 2 })) as {
      records: Array<{ at: number }>;
      next?: { at: number; id: string };
    };
    expect(first.records.map((record) => record.at)).toEqual([now - 1_000, now - 2_000]);
    expect(first.next).toBeDefined();
    const second = (await read.run(context(), {
      via: "desktop",
      limit: 2,
      before: first.next,
    })) as { records: Array<{ at: number }>; next?: unknown };
    expect(second.records.map((record) => record.at)).toEqual([now - 3_000]);
    expect(second.next).toBeUndefined();
  });

  test("refuses the queries the log's own list refuses, before reaching storage", async () => {
    const seen: unknown[][] = [];
    const read = methods(storageOn(sessionsRoot(), seen)).get("approvals/log")!;
    for (const query of [
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { before: { at: Date.now() } },
      { before: { at: Date.now(), id: "x", extra: 1 } },
      { via: "web" },
      { result: "ignored" },
      { sort: "oldest" },
      null,
      [],
      "approved",
    ])
      expect(() => read.run(context(), query as never)).toThrow(InvalidParams);
    expect(seen).toEqual([]);
  });

  test("reports what went wrong in storage, and nothing to a document that changed", async () => {
    const root = sessionsRoot();
    const stopped = methods(Promise.resolve({ request: async <T>() => null as T | null })).get(
      "approvals/log",
    )!;
    await expect(stopped.run(context(), {})).rejects.toThrow("Approval log storage unavailable");
    const broken = methods(
      Promise.resolve({
        request: async () => {
          throw new Error("The approval log is unreadable and was left unchanged");
        },
      }),
    ).get("approvals/log")!;
    const failure = await Promise.resolve(broken.run(context(), {})).catch((error) => error);
    expect(failure).toBeInstanceOf(WorkerCommandError);
    expect(failure.message).toBe("The approval log is unreadable and was left unchanged");
    const gone = context();
    gone.current = false;
    const seen: unknown[][] = [];
    await expect(
      methods(storageOn(root, seen)).get("approvals/log")!.run(gone, {}),
    ).rejects.toThrow("revoked");
    expect(seen).toEqual([]);
  });
});

function legacy(decision: "approve" | "deny", at: number) {
  return {
    decision,
    at,
    envelope: {
      sessionId: "session-legacy",
      requestId: `request-${at}`,
      request: { toolName: "Bash", args: { command: `echo ${at}` } },
    },
  };
}

describe("bringing the window's former history into the log", () => {
  test("imports through the storage thread under a commit reserved for the document", async () => {
    const root = sessionsRoot();
    const now = Date.now();
    const seen: unknown[][] = [];
    const leases: Array<{ permit: Int32Array; released: boolean }> = [];
    const routes = new Map(
      approvalLogWorkbench(storageOn(root, seen), (ctx, abort) => {
        expect(typeof abort).toBe("function");
        ctx.assertCurrent();
        const lease = { permit: permit(), released: false };
        leases.push(lease);
        return {
          permit: lease.permit,
          release() {
            lease.released = true;
          },
        };
      }),
    );
    const entries = [legacy("approve", now - 2_000), legacy("deny", now - 1_000)];
    const write = routes.get("approvals/importLegacy")!;
    expect(await write.run(context(), { entries })).toEqual({
      imported: 2,
      duplicates: 0,
      expired: 0,
      invalid: 0,
    });
    expect(seen).toEqual([
      ["approvalLog/importLegacy", { input: { entries }, permit: leases[0].permit }],
    ]);
    expect(leases.map((lease) => lease.released)).toEqual([true]);
    // The storage thread took the document's one-shot permit inside its write.
    expect(Atomics.load(leases[0].permit, 0)).toBe(1);
    const page = (await routes.get("approvals/log")!.run(context(), {})) as {
      records: Array<{ legacy?: true; result: string; via: unknown }>;
    };
    expect(page.records.map(({ legacy, result, via }) => ({ legacy, result, via }))).toEqual([
      { legacy: true, result: "denied", via: { kind: "desktop" } },
      { legacy: true, result: "approved", via: { kind: "desktop" } },
    ]);
    // Sending the same history again changes nothing.
    expect(await write.run(context(), { entries })).toEqual({
      imported: 0,
      duplicates: 2,
      expired: 0,
      invalid: 0,
    });
  });

  test("refuses an import the log's own import refuses, before reserving a commit", async () => {
    const seen: unknown[][] = [];
    let reserved = 0;
    const write = new Map(
      approvalLogWorkbench(storageOn(sessionsRoot(), seen), () => {
        reserved++;
        return { permit: permit(), release() {} };
      }),
    ).get("approvals/importLegacy")!;
    for (const params of [
      {},
      { entries: "x" },
      { entries: [], extra: 1 },
      { entries: Array(1001).fill(1) },
      null,
      [],
    ])
      expect(() => write.run(context(), params as never)).toThrow(InvalidParams);
    expect([reserved, seen]).toEqual([0, []]);
  });

  test("reports a failed import, releases its commit, and tells a changed document nothing", async () => {
    let released = 0;
    const reserve = () => ({
      permit: permit(),
      release() {
        released++;
      },
    });
    const failing = new Map(
      approvalLogWorkbench(
        Promise.resolve({
          request: async () => {
            throw new Error("The approval log is unreadable and was left unchanged");
          },
        }),
        reserve,
      ),
    ).get("approvals/importLegacy")!;
    const failure = await Promise.resolve(failing.run(context(), { entries: [] })).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(WorkerCommandError);
    expect(failure.message).toBe("The approval log is unreadable and was left unchanged");
    const gone = context();
    const stopped = new Map(
      approvalLogWorkbench(
        Promise.resolve({
          request: async <T>() => {
            gone.current = false;
            return null as T | null;
          },
        }),
        reserve,
      ),
    ).get("approvals/importLegacy")!;
    const revoked = await Promise.resolve(stopped.run(gone, { entries: [] })).catch((e) => e);
    expect(revoked).not.toBeInstanceOf(WorkerCommandError);
    expect(revoked.message).toBe("revoked");
    expect(released).toBe(2);
  });
});
