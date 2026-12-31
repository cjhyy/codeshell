import { FileHistory } from "../session/file-history.js";
import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookRegistry } from "../hooks/registry.js";
import { registerFileHistoryHook } from "./file-history-hook.js";

describe("registerFileHistoryHook", () => {
  it("backs up edits, records creates, resolves patches against run cwd, and disposes", async () => {
    const root = mkdtempSync(join(tmpdir(), "file-history-hook-"));
    const cwd = join(root, "workspace");
    const sessionDir = join(root, "session");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "existing.txt"), "before");
    const hooks = new HookRegistry();
    const disposer = registerFileHistoryHook({
      hooks,
      sessionDir,
      cwd,
      getTurnSeq: () => 7,
      contributions: [
        {
          toolName: "ExampleCompoundEdit",
          resolveTargets: (_args, runCwd) => [join(runCwd, "existing.txt")],
        },
      ],
    });

    try {
      await hooks.emit("on_tool_start", {
        toolName: "Edit",
        toolCallId: "edit-existing",
        args: { file_path: join(cwd, "existing.txt") },
      });
      await hooks.emit("on_tool_end", {
        toolName: "Edit",
        toolCallId: "edit-existing",
        isError: false,
      });
      await hooks.emit("on_tool_start", {
        toolName: "Write",
        toolCallId: "write-created",
        args: { file_path: join(cwd, "created.txt") },
      });
      writeFileSync(join(cwd, "created.txt"), "created");
      await hooks.emit("on_tool_end", {
        toolName: "Write",
        toolCallId: "write-created",
        isError: false,
      });
      await hooks.emit("on_tool_start", {
        toolName: "ExampleCompoundEdit",
        toolCallId: "compound",
        args: { input: "opaque" },
      });
      await hooks.emit("on_tool_end", {
        toolName: "ExampleCompoundEdit",
        toolCallId: "compound",
        isError: false,
      });

      const index = JSON.parse(
        readFileSync(join(sessionDir, "file-history", "index.json"), "utf8"),
      ) as {
        snapshots: Array<{
          filePath: string;
          turnSeq: number;
          timestamp: number;
          backupPath: string;
          hash: string;
          size: number;
        }>;
        created: Array<{ filePath: string; turnSeq: number; realPath?: string }>;
      };
      expect(index.snapshots).toContainEqual(
        expect.objectContaining({
          filePath: join(cwd, "existing.txt"),
          turnSeq: 7,
          timestamp: expect.any(Number),
          backupPath: expect.any(String),
          hash: expect.any(String),
          size: 6,
        }),
      );
      expect(index.created).toEqual([
        {
          filePath: join(cwd, "created.txt"),
          turnSeq: 7,
          realPath: expect.stringContaining("/created.txt"),
          afterHash: expect.any(String),
        },
      ]);

      disposer.dispose();
      expect(hooks.hasHooks("on_tool_start")).toBe(false);
      expect(hooks.hasHooks("on_tool_end")).toBe(false);
      expect(hooks.hasHooks("post_tool_use")).toBe(false);
      disposer.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("commits create markers only after success and backs up the file behind a symlink", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "file-history-hook-failure-"));
    const cwd = join(root, "workspace");
    const sessionDir = join(root, "session");
    mkdirSync(cwd, { recursive: true });
    const outside = join(root, "outside.txt");
    const linked = join(cwd, "linked.txt");
    writeFileSync(outside, "keep");
    symlinkSync(outside, linked);
    const hooks = new HookRegistry();
    const disposer = registerFileHistoryHook({
      hooks,
      sessionDir,
      cwd,
      getTurnSeq: () => 9,
    });

    try {
      await hooks.emit("on_tool_start", {
        toolName: "Write",
        toolCallId: "failed-create",
        args: { file_path: join(cwd, "failed.txt") },
      });
      await hooks.emit("on_tool_end", {
        toolName: "Write",
        toolCallId: "failed-create",
        isError: true,
      });
      await hooks.emit("on_tool_start", {
        toolName: "Write",
        toolCallId: "symlink-write",
        args: { file_path: linked },
      });
      await hooks.emit("on_tool_end", {
        toolName: "Write",
        toolCallId: "symlink-write",
        isError: true,
      });
      expect(FileHistory.loadFromDir(sessionDir).getAllSnapshots()).toEqual([]);
      await hooks.emit("on_tool_start", {
        toolName: "Write",
        toolCallId: "symlink-ok",
        args: { file_path: linked },
      });
      await hooks.emit("on_tool_end", {
        toolName: "Write",
        toolCallId: "symlink-ok",
        isError: false,
      });

      const index = JSON.parse(
        readFileSync(join(sessionDir, "file-history", "index.json"), "utf8"),
      ) as { snapshots: Array<{ filePath: string }>; created: unknown[] };
      expect(index.created).toEqual([]);
      expect(index.snapshots.map((snapshot) => snapshot.filePath)).toEqual([realpathSync(outside)]);
      expect(readFileSync(outside, "utf8")).toBe("keep");
    } finally {
      disposer.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it.each(["failed", "success"])(
  "undo history and later manual changes after a %s tool",
  async (outcome) => {
    const root = mkdtempSync(join(tmpdir(), "history-changes-"));
    const hooks = new HookRegistry();
    const sessionDir = join(root, "session");
    const file = join(root, "edited.txt");
    const created = join(root, "created.txt");
    const disposer = registerFileHistoryHook({ hooks, sessionDir, cwd: root, getTurnSeq: () => 3 });
    const plan = () => FileHistory.loadFromDir(sessionDir).getLatestTurnUndoPlan();
    const start = (toolCallId: string, target = file) =>
      hooks.emit("on_tool_start", { toolName: "Write", toolCallId, args: { file_path: target } });
    const finish = (toolCallId: string, isError = false) =>
      hooks.emit("on_tool_end", { toolName: "Write", toolCallId, isError });
    try {
      writeFileSync(file, "before");
      if (outcome === "failed") {
        await start("failed");
        await finish("failed", true);
        expect(plan()).toBeNull();
        return;
      }
      await start("ok");
      writeFileSync(file, "first edit");
      await finish("ok");
      await start("again");
      writeFileSync(file, "second edit");
      await finish("again");
      await start("create", created);
      writeFileSync(created, "new");
      await finish("create");
      expect(plan()?.changedPaths ?? []).toEqual([]);
      writeFileSync(file, "manual");
      rmSync(created);
      expect(plan()?.changedPaths?.sort()).toEqual([file, created].sort());
    } finally {
      disposer.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
