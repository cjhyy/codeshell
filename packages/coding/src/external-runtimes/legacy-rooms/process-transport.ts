import type { ChildProcess, SpawnOptions } from "node:child_process";

/** Host-owned process operations used by both legacy CLI room protocols. */
export interface RoomProcessTransport {
  launch(command: string, args: string[], options: SpawnOptions): ChildProcess;
  waitForSpawn(child: ChildProcess): Promise<void>;
  releaseStdioAfterExit(child: ChildProcess): void;
  stop(child: ChildProcess): void;
  stopAndWait(child: ChildProcess, timeoutMs: number): Promise<boolean>;
}
