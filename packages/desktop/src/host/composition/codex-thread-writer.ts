import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import {
  assertRoomProcessAvailable,
  createCodexThreadWriter,
  RoomWriterOccupiedError,
} from "@cjhyy/code-shell-host/external-rooms";

/** Desktop Host and independent Engine workers share this ownership directory. */
export function desktopCodexThreadWriter(
  room?: Parameters<typeof createCodexThreadWriter>[1],
  legacyDirectory = room?.directory,
) {
  const writer = createCodexThreadWriter(join(codeShellHome(), "runtime-thread-writers"), room);
  const assertLegacyExit = (thread?: string) => {
    if (legacyDirectory && thread)
      assertRoomProcessAvailable(legacyDirectory, [JSON.stringify(["codex", thread])]);
  };
  return {
    ...writer,
    isOccupied: (error: unknown) => error instanceof RoomWriterOccupiedError,
    launch(...args: Parameters<typeof writer.launch>) {
      assertLegacyExit(args[3]);
      return writer.launch(...args);
    },
    bind(thread: string) {
      assertLegacyExit(thread);
      writer.bind(thread);
    },
  };
}
