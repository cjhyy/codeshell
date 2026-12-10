import { expect, test } from "bun:test";
import type { MobileSessionMeta } from "@cjhyy/code-shell-core";
import { readMobileRecentActivity } from "../packages/desktop/src/main/mobile-remote/recent-activity";
import type { MimiRecentSessionsSnapshot } from "../packages/desktop/src/shared/mimi-recent-sessions";

const now = Date.UTC(2026, 11, 7);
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
