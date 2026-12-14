import { ToolRegistry } from "@cjhyy/code-shell-core";
import type { RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import type { CodexRoomLaunch } from "./codex-session-agent.js";
import type { ClaudeRoomLaunch } from "./claude-session-agent.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";

/** How the Host resolves a built-in runtime executable for external Sessions. */
export type RoomExecutable = (
  room: { id: string; cwd: string; model?: string },
  signal: AbortSignal,
) => Promise<{
  providerLaunch?: { command: string; env?: NodeJS.ProcessEnv };
  modelSupportsVision?: boolean;
}>;
export type CodexRoomExecutable = RoomExecutable;

/**
 * One room's lease on its built-in runtime. It gets no CodeShell Host tools
 * and no project permission rules; the provider's own permission tier follows
 * the room's mode. The thread/process ownership, workspace authorization and
 * turn receipts are applied by the room agent around it.
 *
 * A missing executable or a failed resolution is reported with its reason; it
 * never falls back to another backend or to a previous driver.
 */
function roomLaunch(name: string, resolve: RoomExecutable) {
  return async (room: Readonly<RoomMeta>, signal: AbortSignal) => {
    signal.throwIfAborted();
    const model = room.modelKey ? parseExternalRuntimeModelKey(room.modelKey)?.model : undefined;
    let resolved: Awaited<ReturnType<RoomExecutable>>;
    try {
      resolved = await resolve({ id: room.id, cwd: room.cwd, ...(model ? { model } : {}) }, signal);
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`无法启动 ${name}：${reason}。请检查 ${name} 后重新选择运行时。`, {
        cause: error,
      });
    }
    signal.throwIfAborted();
    if (!resolved.providerLaunch?.command)
      throw new Error(`未找到 ${name} 可执行文件。请检查 ${name} 安装后重新选择运行时。`);
    let released = false;
    return {
      options: {
        registry: new ToolRegistry({ builtinTools: [] }),
        presetRules: [],
        projectTrusted: false,
        visibility: {
          cwd: room.cwd,
          host: "desktop" as const,
          hasGoal: false,
          isSubAgent: false,
        },
        providerLaunch: resolved.providerLaunch,
        ...(resolved.modelSupportsVision !== undefined
          ? { modelSupportsVision: resolved.modelSupportsVision }
          : {}),
        getRuntimeToolAuthorization: () => false,
      },
      assertCurrent() {
        // The lease outlives the turn that acquired it; only release ends it.
        if (released) throw new Error(`${name} 房间连接已释放。`);
      },
      release() {
        released = true;
      },
    };
  };
}

/**
 * A room's Codex thread runs on the same official app-server connection as an
 * external Session. Native approvals stay declined (`never`), exactly like the
 * previous `codex exec` driver, whose sandbox tier was the guardrail.
 */
export function codexRoomLaunch(resolve: RoomExecutable): CodexRoomLaunch {
  return roomLaunch("Codex", resolve);
}

/**
 * A room's Claude Code conversation runs on the same external-runtime session
 * as a Desktop Claude Code Session (one process per turn, resumed by id).
 */
export function claudeRoomLaunch(resolve: RoomExecutable): ClaudeRoomLaunch {
  return roomLaunch("Claude Code", resolve);
}
