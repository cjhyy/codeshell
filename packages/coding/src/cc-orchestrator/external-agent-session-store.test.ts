import { describe, it, expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { ExternalAgentSessionStore } from "./external-agent-session-store.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForChild(
  child: ReturnType<typeof spawn>,
): Promise<{ code: number | null; stderr: string }> {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function waitForStdout(child: ReturnType<typeof spawn>, text: string): Promise<void> {
  let stdout = "";
  child.stdout?.setEncoding("utf8");
  return new Promise((resolve) => {
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes(text)) resolve();
    });
  });
}

describe("ExternalAgentSessionStore", () => {
  it("persists cwd bindings keyed by cli + sessionId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-"));
    try {
      const file = join(dir, "sessions.json");
      const a = new ExternalAgentSessionStore(file);
      await a.record({ cli: "claude", sessionId: "S1", cwd: "/repo/a" });
      await a.record({ cli: "codex", sessionId: "S1", cwd: "/repo/b" });

      const b = new ExternalAgentSessionStore(file);
      expect(b.get("claude", "S1")?.cwd).toBe("/repo/a");
      expect(b.get("codex", "S1")?.cwd).toBe("/repo/b");
      expect(b.list().map(({ cli, sessionId, cwd }) => ({ cli, sessionId, cwd }))).toEqual([
        { cli: "claude", sessionId: "S1", cwd: "/repo/a" },
        { cli: "codex", sessionId: "S1", cwd: "/repo/b" },
      ]);
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes legacy runtime identities and leaves an unknown runtime in the file, unused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-runtime-"));
    try {
      const file = join(dir, "sessions.json");
      const unknown = {
        cli: "codex",
        runtimeId: "other",
        sessionId: "unknown",
        cwd: dir,
        updatedAt: 5,
      };
      writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          sessions: [
            { cli: "claude", runtimeId: "claude", sessionId: "legacy", cwd: dir, updatedAt: 5 },
            unknown,
          ],
        }),
      );
      const store = new ExternalAgentSessionStore(file);
      expect(store.list().map(({ runtimeId }) => runtimeId)).toEqual(["claude-code"]);
      await store.record({ cli: "claude", sessionId: "new", cwd: dir });
      const stored = JSON.parse(readFileSync(file, "utf8"));
      expect(stored.sessions).toHaveLength(3);
      expect(stored.sessions).toContainEqual(unknown);
      expect(
        stored.sessions
          .filter((binding: { sessionId: string }) => binding.sessionId !== "unknown")
          .every(
            (binding: { cli: string; runtimeId: string }) =>
              binding.cli === "claude" && binding.runtimeId === "claude-code",
          ),
      ).toBe(true);
      expect(store.list().map(({ sessionId }) => sessionId)).toEqual(["legacy", "new"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears explicitly retired worktree fields in optimistic and persisted bindings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-clear-"));
    try {
      const file = join(dir, "sessions.json");
      const store = new ExternalAgentSessionStore(file);
      await store.record({
        cli: "claude",
        sessionId: "S",
        cwd: "/repo/worktree",
        workspaceRoot: "/repo",
        worktreePath: "/repo/worktree",
        worktreeBranch: "old",
        worktreeBaseRef: "old-base",
        isolation: "worktree",
      });
      const update = store.record({
        cli: "claude",
        sessionId: "S",
        cwd: "/repo",
        workspaceRoot: undefined,
        worktreePath: undefined,
        worktreeBranch: undefined,
        worktreeBaseRef: undefined,
        isolation: "current",
      });
      expect(store.get("claude", "S")?.worktreePath).toBeUndefined();
      await update;
      const restored = new ExternalAgentSessionStore(file).get("claude", "S");
      expect(restored?.workspaceRoot).toBeUndefined();
      expect(restored?.worktreePath).toBeUndefined();
      expect(restored?.worktreeBranch).toBeUndefined();
      expect(restored?.worktreeBaseRef).toBeUndefined();
      expect(restored?.cwd).toBe("/repo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("updates an existing binding and preserves optional worktree fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-"));
    try {
      const file = join(dir, "sessions.json");
      const store = new ExternalAgentSessionStore(file);

      await store.record({ cli: "claude", sessionId: "S1", cwd: "/repo/old" });
      await store.record({
        cli: "claude",
        sessionId: "S1",
        cwd: "/repo/new",
        worktreePath: "/repo/new",
        worktreeBranch: "agent/s1",
      });

      expect(store.get("claude", "S1")).toMatchObject({
        cli: "claude",
        sessionId: "S1",
        cwd: "/repo/new",
        worktreePath: "/repo/new",
        worktreeBranch: "agent/s1",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes cwd before storing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-cwd-"));
    const prevCwd = process.cwd();
    try {
      const project = join(dir, "project");
      mkdirSync(project);
      process.chdir(dir);
      const store = new ExternalAgentSessionStore(join(dir, "sessions.json"));

      await store.record({ cli: "claude", sessionId: "S1", cwd: "project/" });

      expect(store.get("claude", "S1")?.cwd).toBe(realpathSync(project));
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves interleaved upserts from concurrent writers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-race-"));
    try {
      const file = join(dir, "sessions.json");
      const firstCwd = join(dir, "first");
      const secondCwd = join(dir, "second");
      mkdirSync(firstCwd);
      mkdirSync(secondCwd);

      // Simulate writer A holding the store lock while writer B starts. The
      // pre-fix store ignored this directory, letting B save a stale snapshot
      // that A then overwrote below.
      mkdirSync(`${file}.lock`);
      const repositoryRoot = resolve(import.meta.dir, "../../../..");
      const moduleUrl = pathToFileURL(
        join(repositoryRoot, "packages/coding/src/cc-orchestrator/external-agent-session-store.ts"),
      ).href;
      const child = spawn(
        process.execPath,
        [
          "--eval",
          `
          import { ExternalAgentSessionStore } from ${JSON.stringify(moduleUrl)};
          process.stdout.write("ready\\n");
          await new ExternalAgentSessionStore(${JSON.stringify(file)}).record({
            cli: "claude",
            sessionId: "S2",
            cwd: ${JSON.stringify(secondCwd)}
          });
        `,
        ],
        {
          cwd: repositoryRoot,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const childDone = waitForChild(child);
      await Promise.race([
        waitForStdout(child, "ready"),
        childDone.then((result) => {
          throw new Error(`child exited before ready (code ${result.code}): ${result.stderr}`);
        }),
      ]);
      const exitedBeforeUnlock = await Promise.race([
        childDone.then(() => true),
        delay(300).then(() => false),
      ]);

      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          sessions: [
            {
              cli: "claude",
              sessionId: "S1",
              cwd: firstCwd,
              updatedAt: 1,
            },
          ],
        }) + "\n",
        "utf-8",
      );
      rmSync(`${file}.lock`, { recursive: true, force: true });

      const childResult = await childDone;
      expect(childResult.code).toBe(0);
      expect(childResult.stderr).toBe("");
      expect(exitedBeforeUnlock).toBe(false);

      const store = new ExternalAgentSessionStore(file);
      expect(store.get("claude", "S1")?.cwd).toBe(realpathSync(firstCwd));
      expect(store.get("claude", "S2")?.cwd).toBe(realpathSync(secondCwd));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined for missing or invalid records", () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-"));
    try {
      const store = new ExternalAgentSessionStore(join(dir, "sessions.json"));
      expect(store.get("claude", "missing")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds legacy and new bindings by last use and reloads another writer's atomic replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-bounded-"));
    try {
      const file = join(dir, "sessions.json");
      const legacy = Array.from({ length: 4100 }, (_, i) => ({
        cli: "codex",
        sessionId: "s" + i,
        cwd: dir,
        updatedAt: i,
      }));
      writeFileSync(file, JSON.stringify({ version: 1, sessions: legacy }));
      const reader = new ExternalAgentSessionStore(file);
      expect(reader.list()).toHaveLength(4096);
      expect(reader.get("codex", "s0")).toBeUndefined();
      const copy = reader.get("codex", "s4099")!;
      copy.cwd = "/changed-cache";
      expect(reader.get("codex", "s4099")?.cwd).toBe(realpathSync(dir));
      const writer = new ExternalAgentSessionStore(file);
      await writer.record({ cli: "claude", sessionId: "new", cwd: dir });
      expect(reader.get("claude", "new")).toBeDefined();
      const persisted = JSON.parse(readFileSync(file, "utf8"));
      expect(persisted.sessions).toHaveLength(4096);
      expect(persisted.sessions[0].sessionId).toBe("s5");
      const replacement = join(dir, "other");
      writeFileSync(replacement, JSON.stringify({ version: 2, sessions: [legacy[0]] }));
      renameSync(replacement, file);
      expect(reader.get("claude", "new")).toBeUndefined();
      expect(reader.get("codex", "s0")).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a store written by a newer version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-newer-"));
    try {
      const file = join(dir, "sessions.json");
      const newer = JSON.stringify({ version: 3, sessions: [] });
      writeFileSync(file, newer);
      const store = new ExternalAgentSessionStore(file);
      await expect(store.record({ cli: "claude", sessionId: "S1", cwd: dir })).rejects.toThrow(
        "newer version",
      );
      expect(readFileSync(file, "utf8")).toBe(newer);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a corrupt store during an upsert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "external-agent-store-corrupt-"));
    try {
      const file = join(dir, "sessions.json");
      writeFileSync(file, "{ torn", "utf-8");
      const store = new ExternalAgentSessionStore(file);
      await expect(store.record({ cli: "claude", sessionId: "S1", cwd: dir })).rejects.toThrow();
      expect(readFileSync(file, "utf-8")).toBe("{ torn");
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
