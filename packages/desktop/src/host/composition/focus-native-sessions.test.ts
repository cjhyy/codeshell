import { describe, expect, test } from "bun:test";
import { HostBusinessCalls } from "./business-calls.js";
import { focusDigestOperation, listFocusNativeSessions } from "./focus-native-sessions.js";

const NOW = Date.UTC(2026, 11, 8, 4);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function row(id: string, updatedAt: number, patch: Record<string, unknown> = {}) {
  return {
    id,
    engineSessionId: id,
    cwd: "/work/codeshell",
    title: `标题 ${id}`,
    updatedAt,
    origin: "desktop" as const,
    ...patch,
  };
}

/** The index's one page, newest first. */
function onePage(rows: ReturnType<typeof row>[]) {
  return async () => ({ sessions: rows, nextCursor: null }) as never;
}

describe("CodeShell sessions pinned to a Focus", () => {
  test("an automation run the owner pinned is listed inside the window; other runs and sub-agents are not", async () => {
    const list = onePage([
      row("desk", NOW - HOUR),
      row("cron-pinned", NOW - 2 * HOUR, { origin: "automation", status: "completed" }),
      row("cron", NOW - 3 * HOUR, { origin: "automation" }),
      row("child", NOW - 4 * HOUR, { parentSessionId: "desk" }),
      row("sub", NOW - 5 * HOUR, { origin: "subagent" }),
      row("cron-old", NOW - 9 * DAY, { origin: "automation" }),
    ]);
    const since = NOW - 7 * DAY;
    // A sub-agent belongs to its parent's record, pinned or not; a pin does not widen the window.
    const pinned = [
      "codeshell:cron-pinned",
      "codeshell:child",
      "codeshell:sub",
      "codeshell:cron-old",
    ];
    expect(await listFocusNativeSessions(list, { since, pinned })).toEqual([
      { id: "desk", title: "标题 desk", cwd: "/work/codeshell" },
      { id: "cron-pinned", title: "标题 cron-pinned", cwd: "/work/codeshell", status: "completed" },
    ]);
    // Without a pin an automation run stays out.
    expect((await listFocusNativeSessions(list, { since })).map((one) => one.id)).toEqual(["desk"]);
  });
});

test("withdrawal during a catalog page stops pagination", async () => {
  const controller = new AbortController();
  let pages = 0;
  const query = listFocusNativeSessions(
    async () => {
      controller.abort();
      return { sessions: [], nextCursor: ++pages === 1 ? "more" : null } as never;
    },
    { since: NOW - HOUR },
    controller.signal,
  );
  await expect(query).rejects.toThrow();
  expect(pages).toBe(1);
});

test("business withdrawal revokes the history thread's own permit, without poisoning a retry", async () => {
  const entered = Promise.withResolvers<Int32Array>();
  const release = Promise.withResolvers<void>();
  const permits: Int32Array[] = [];
  const calls = new HostBusinessCalls({
    "focus/digests": focusDigestOperation(onePage([]), {
      async focusDigests(_, permit) {
        permits.push(permit!);
        entered.resolve(permit!);
        await release.promise;
        return {
          segments: [],
          left: 0,
          sources: { claude: { enabled: false }, codex: { enabled: false } },
        };
      },
    }),
  });
  const input = { now: NOW, since: NOW - HOUR, seen: {}, ignored: [], limit: 60 };
  const scan = calls.run("first", "focus/digests", input);
  const permit = await entered.promise;
  calls.revoke("first");
  expect(Atomics.load(permit, 0)).toBe(-1);
  release.resolve();
  await expect(scan).rejects.toThrow("no longer owns");
  await expect(calls.run("second", "focus/digests", input)).resolves.toMatchObject({ left: 0 });
  expect(Atomics.load(permits[1]!, 0)).toBe(0);
});
