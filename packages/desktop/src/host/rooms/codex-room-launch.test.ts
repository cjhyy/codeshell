import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import { claudeRoomLaunch, codexRoomLaunch } from "./codex-room-launch.js";

const room = {
  id: "room-1",
  cwd: "/workspace",
  kind: "codex",
  permissionMode: "acceptEdits",
  modelKey: "codex/gpt-5.5",
} as RoomMeta;

describe("production Codex room launch", () => {
  test("uses the Host-resolved built-in executable with no Host tools or project rules", async () => {
    const asked: unknown[] = [];
    const launch = codexRoomLaunch(async (target) => {
      asked.push(target);
      return { providerLaunch: { command: "/opt/bin/codex", env: { PATH: "/opt/bin" } } };
    });
    const lease = await launch(room, new AbortController().signal);
    expect(asked).toEqual([{ id: "room-1", cwd: "/workspace", model: "gpt-5.5" }]);
    expect(lease.options.providerLaunch).toEqual({
      command: "/opt/bin/codex",
      env: { PATH: "/opt/bin" },
    });
    expect(lease.options.projectTrusted).toBe(false);
    expect(lease.options.presetRules).toEqual([]);
    expect(lease.options.registry.listTools()).toEqual([]);
    expect(lease.options.getRuntimeToolAuthorization?.()).toBe(false);
    // Native approvals stay declined, like the previous exec driver.
    expect(lease.canApproveNative).toBeUndefined();
    expect(lease.options).not.toHaveProperty("admission");
    expect(lease.options).not.toHaveProperty("codexClient");
  });

  test("the lease stays current across turns until it is released", async () => {
    const turn = new AbortController();
    const lease = await codexRoomLaunch(async () => ({
      providerLaunch: { command: "/opt/bin/codex" },
    }))(room, turn.signal);
    turn.abort();
    expect(() => lease.assertCurrent()).not.toThrow();
    await lease.release();
    expect(() => lease.assertCurrent()).toThrow("Codex 房间连接已释放");
  });

  test("a missing or failing executable is reported with its reason, with no fallback", async () => {
    await expect(
      codexRoomLaunch(async () => ({}))(room, new AbortController().signal),
    ).rejects.toThrow("未找到 Codex 可执行文件");
    await expect(
      codexRoomLaunch(async () => {
        throw Error("Codex executable is not installed");
      })(room, new AbortController().signal),
    ).rejects.toThrow("无法启动 Codex：Codex executable is not installed");
  });

  test("an aborted request does not resolve the executable", async () => {
    let asked = false;
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      codexRoomLaunch(async () => {
        asked = true;
        return { providerLaunch: { command: "codex" } };
      })(room, aborted.signal),
    ).rejects.toThrow();
    expect(asked).toBe(false);
  });

  test("the formal remote-services entry supplies the launch (static assembly check)", () => {
    const source = (path: string) =>
      readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
    const utility = source("../../main/desktop-host/utility.ts");
    const binding = utility.slice(utility.indexOf("remote = bindRemoteServices("));
    expect(binding.slice(0, binding.indexOf("});"))).toContain(
      "codexRoomLaunch: desktopCodexRoomLaunch(runtimeDirectory)",
    );
    expect(source("./service.ts")).toContain("codexRoomLaunch: sources.codexRoomLaunch");
    expect(source("./runtime.ts")).toContain(
      'if (room.kind === "codex" && options.codexRoomLaunch)',
    );
  });
});

describe("production Claude Code room launch", () => {
  const claudeRoom = {
    ...room,
    kind: "claude-code",
    permissionMode: "default",
    modelKey: "claude-code/sonnet",
  } as RoomMeta;

  test("uses the Host-resolved built-in executable with no Host tools or project rules", async () => {
    const asked: unknown[] = [];
    const lease = await claudeRoomLaunch(async (target) => {
      asked.push(target);
      return { providerLaunch: { command: "/opt/bin/claude" }, modelSupportsVision: true };
    })(claudeRoom, new AbortController().signal);
    expect(asked).toEqual([{ id: "room-1", cwd: "/workspace", model: "sonnet" }]);
    expect(lease.options.providerLaunch).toEqual({ command: "/opt/bin/claude" });
    expect(lease.options.modelSupportsVision).toBe(true);
    expect(lease.options.projectTrusted).toBe(false);
    expect(lease.options.presetRules).toEqual([]);
    expect(lease.options.registry.listTools()).toEqual([]);
    expect(lease.options).not.toHaveProperty("admission");
    await lease.release();
    expect(() => lease.assertCurrent()).toThrow("Claude Code 房间连接已释放");
  });

  test("a missing or failing executable is reported with its reason, with no fallback", async () => {
    await expect(
      claudeRoomLaunch(async () => ({}))(claudeRoom, new AbortController().signal),
    ).rejects.toThrow("未找到 Claude Code 可执行文件");
    await expect(
      claudeRoomLaunch(async () => {
        throw Error("Claude Code CLI was not found");
      })(claudeRoom, new AbortController().signal),
    ).rejects.toThrow("无法启动 Claude Code：Claude Code CLI was not found");
  });

  test("the formal entry supplies the launch and never builds the resident driver for it", () => {
    const source = (path: string) =>
      readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
    const utility = source("../../main/desktop-host/utility.ts");
    const binding = utility.slice(utility.indexOf("remote = bindRemoteServices("));
    expect(binding.slice(0, binding.indexOf("});"))).toContain(
      "claudeRoomLaunch: desktopClaudeRoomLaunch(runtimeDirectory)",
    );
    expect(source("./service.ts")).toContain("claudeRoomLaunch: sources.claudeRoomLaunch");
    const runtime = source("./runtime.ts");
    const unified = runtime.indexOf('if (room.kind === "claude-code" && options.claudeRoomLaunch)');
    expect(unified).toBeGreaterThan(0);
    // The unified agent returns before the legacy resident process is reachable.
    expect(unified).toBeLessThan(runtime.indexOf("new ResidentAgentProcess("));
    expect(runtime.slice(unified, runtime.indexOf("new ResidentAgentProcess("))).toContain(
      "return new ClaudeSessionRoomAgent(",
    );
    const composition = source("../composition/codex-room-launch.ts");
    expect(composition).toContain('builtinRoomExecutable("claude-code", directory)');
  });
});
