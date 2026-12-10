import { describe, expect, test } from "bun:test";
import { listFocusNativeSessions } from "./focus-native-sessions.js";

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
