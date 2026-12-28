import type { ChildProcess, SpawnOptions } from "node:child_process";

/** Supplied by the Host for a single managed CLI process. */
export interface CodexThreadWriter {
  /** Keeps `options.detached`: a stop signals the process group that gives the CLI. */
  launch(command: string, args: string[], options: SpawnOptions, resumeId?: string): ChildProcess;
  /** Only a proven claim on the explicitly requested thread. */
  isOccupied?(error: unknown): boolean;
  bind(threadId: string): void;
  assertCurrent(threadId: string): void;
}
