import { createCodingModule as createModule } from "@cjhyy/code-shell-capability-coding/capability";
import { desktopCodexThreadWriter } from "../host/composition/codex-thread-writer.js";
import { registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";

/** Loaded in each Desktop Engine worker so DriveAgent retains Host ownership. */
export function createCodingModule() {
  registerProjectSettingsTrust();
  const previousRoomProcesses = process.env.CODE_SHELL_DESKTOP_ROOM_PROCESSES;
  return createModule(() => desktopCodexThreadWriter(undefined, previousRoomProcesses));
}
