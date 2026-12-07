import { expect, test } from "bun:test";
import type { MobileSessionMeta } from "@cjhyy/code-shell-core";
import { recentActivity } from "../apps/mobile/src/mimi-activity";
import { readMobileRecentActivity } from "../packages/desktop/src/main/mobile-remote/recent-activity";
import type { MimiRecentSessionsSnapshot } from "../packages/desktop/src/shared/mimi-recent-sessions";

const now = Date.UTC(2026, 11, 7);
const dayStart = now - 86400000;
const session = (id: string, updatedAt: number): MobileSessionMeta => ({
  id,
  title: id,
  cwd: "/demo",
  origin: "desktop",
  updatedAt,
});
const external: MimiRecentSessionsSnapshot = {
  refreshedAt: now,
  sinceDays: 1,
  sources: { codex: { enabled: true }, claude: { enabled: true } },
  sessions: [
    {
      source: "codex",
      sessionId: "same",
      title: "Codex thread",
      cwd: "/demo",
      lastActiveAt: now - 1,
    },
    {
      source: "claude",
      sessionId: "same",
      title: "Claude thread",
      cwd: "/demo",
      lastActiveAt: now - 3,
    },
  ],
};

test("one rolling 24-hour window orders all three sources and preserves independent session identities", () => {
  const rows = recentActivity(
    [session("too-old", dayStart - 1), session("boundary", dayStart), session("same", now - 2)],
    external.sessions,
    now,
  );
  expect(rows.map((r) => [r.title, r.source])).toEqual([
    ["Codex thread", "Codex"],
    ["same", "CodeShell"],
    ["Claude thread", "Claude Code"],
    ["boundary", "CodeShell"],
  ]);
  expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
});

test("the 30-row limit applies after merging and keeps host-managed CLI sessions navigable", () => {
  const sessions = Array.from({ length: 50 }, (_, i) => session(String(i), now - 50 + i));
  sessions[49]!.model = "claude-code/opus";
  sessions[48]!.provider = "codex";
  const rows = recentActivity(sessions, external.sessions, now);
  expect(rows).toHaveLength(30);
  expect(rows.find((r) => r.id === "49")).toMatchObject({
    source: "Claude Code",
    key: "session:49",
  });
  expect(rows.find((r) => r.id === "48")).toMatchObject({ source: "Codex", key: "session:48" });
  expect(rows.at(-1)?.id).toBe("22");
});

test("activity reads the host catalog without panels and keeps a working source if the other fails", async () => {
  const disk = { ...session("native", now), engineSessionId: "native", origin: "desktop" as const };
  const snapshot = await readMobileRecentActivity(
    async (options) => {
      expect(options).toEqual({ limit: 30 });
      return {
        sessions: [disk, { ...disk, id: "child", parentSessionId: "native" }],
        nextCursor: null,
      };
    },
    async () => {
      throw Error("worker unavailable");
    },
  );
  expect(snapshot.nativeSessions.map((s) => s.id)).toEqual(["native"]);
  expect(snapshot.errors.length).toBe(1);
  const partial = await readMobileRecentActivity(
    async () => {
      throw Error("index unavailable");
    },
    async () => external,
  );
  expect(partial.external?.sessions).toEqual(external.sessions);
  expect(partial.nativeSessions).toEqual([]);
});
