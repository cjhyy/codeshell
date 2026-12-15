import type { BackgroundWorktreeDelivery } from "../tool-system/builtin/background-jobs.js";
import type { SandboxBackend } from "../tool-system/sandbox/index.js";
import { readBackgroundWaitRef } from "./background-wait.js";

export interface ShellDeliveryRef {
  workRef: string;
  startedAt: number;
}

export interface ShellAttempt extends ShellDeliveryRef {
  sessionId: string;
  shellId: string;
}

/** Only the owning Engine supplies this capability. Model input cannot select an existing lease. */
export type PrepareShellTask = (
  attempt: Readonly<ShellAttempt>,
  signal: AbortSignal,
) => Promise<{
  cwd: string;
  sandbox: SandboxBackend;
  publish(delivery: BackgroundWorktreeDelivery): ShellDeliveryRef;
  capture(signal: AbortSignal): Promise<BackgroundWorktreeDelivery | undefined>;
  current(): boolean;
  release(): Promise<void>;
}>;

export function validShellDeliveryRef(value: unknown, shellId?: string): value is ShellDeliveryRef {
  const ref = value as ShellDeliveryRef | undefined;
  if (
    !ref ||
    !Number.isSafeInteger(ref.startedAt) ||
    ref.startedAt <= 0 ||
    typeof ref.workRef !== "string" ||
    ref.workRef.length > 256
  )
    return false;
  const parsed = readBackgroundWaitRef(ref.workRef);
  return (
    parsed?.kind === "shell" &&
    /^bg_[a-z0-9]+$/.test(parsed.id) &&
    (!shellId || shellId === parsed.id)
  );
}
