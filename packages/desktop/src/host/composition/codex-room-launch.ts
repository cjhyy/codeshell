import { prepareExternalRuntimeProvider } from "../../main/external-runtime-launch.js";
import { createDesktopRuntimeLaunchResolver } from "../../main/runtime-launch-environment.js";
import {
  claudeRoomLaunch,
  codexRoomLaunch,
  type RoomExecutable,
} from "../rooms/codex-room-launch.js";
import type { ExternalRuntimeDirectory } from "./external-runtime-directory.js";

/**
 * Rooms resolve the built-in Codex executable through the same runtime
 * directory and login-PATH resolver as external Sessions. Only the built-in
 * runtime is eligible: no locally described runtime or admission is used.
 */
function builtinRoomExecutable(
  kind: "codex" | "claude-code",
  directory: ExternalRuntimeDirectory,
): RoomExecutable {
  const prepare = createDesktopRuntimeLaunchResolver();
  return async (room) => {
    const { options } = await prepareExternalRuntimeProvider(
      {
        kind,
        runtimeId: kind,
        sessionId: room.id,
        cwd: room.cwd,
        ...(room.model ? { model: room.model } : {}),
      },
      prepare,
      undefined,
      false,
      false,
      directory,
    );
    return options;
  };
}

export function desktopCodexRoomLaunch(directory: ExternalRuntimeDirectory) {
  return codexRoomLaunch(builtinRoomExecutable("codex", directory));
}

/** Claude Code rooms resolve the built-in `claude` executable the same way. */
export function desktopClaudeRoomLaunch(directory: ExternalRuntimeDirectory) {
  return claudeRoomLaunch(builtinRoomExecutable("claude-code", directory));
}
