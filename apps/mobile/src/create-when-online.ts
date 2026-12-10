import { useEffect, useMemo, useState } from "react";

/** How long a tap made while the computer reconnects waits before it gives up. */
export const CONNECT_WAIT_MS = 10_000;
/** How long the "did not connect" message stays up. */
export const CONNECT_FAILED_NOTICE_MS = 5_000;

export type ConnectWait = "waiting" | "failed" | undefined;

/**
 * Holds the latest new-session / open tap made while the phone is still
 * connecting (e.g. right after returning from the background), runs it once the
 * computer is online, and reports when it did not connect in time — instead of
 * dropping the tap silently while the buttons look enabled.
 */
export class DeferredUntilOnline {
  private action?: () => void;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly onState: (state: ConnectWait) => void,
    private readonly waitMs = CONNECT_WAIT_MS,
    private readonly noticeMs = CONNECT_FAILED_NOTICE_MS,
  ) {}

  /** Replace any earlier waiting tap: only the latest intent runs. */
  defer(action: () => void): void {
    clearTimeout(this.timer);
    this.action = action;
    this.onState("waiting");
    this.timer = setTimeout(() => {
      this.action = undefined;
      this.onState("failed");
      this.timer = setTimeout(() => this.onState(undefined), this.noticeMs);
    }, this.waitMs);
  }

  /** The computer is online: run the waiting tap, if any. */
  online(): void {
    const action = this.action;
    if (!action) return;
    this.cancel();
    action();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.action = undefined;
    this.onState(undefined);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.action = undefined;
  }
}

/**
 * Run a tap now when online, or hold it until the connection comes back.
 * The deferred action must read the latest render's state (pass a ref-backed thunk).
 */
export function useWhenOnline(status: string) {
  const [state, setState] = useState<ConnectWait>();
  const gate = useMemo(() => new DeferredUntilOnline(setState), []);
  useEffect(() => () => gate.dispose(), [gate]);
  useEffect(() => {
    if (status === "online") gate.online();
    else if (status === "unpaired") gate.cancel();
  }, [status, gate]);
  return {
    state,
    defer: (action: () => void) => {
      if (status !== "unpaired") gate.defer(action);
    },
    /** The user left the place the tap was made: do not run it later. */
    cancel: () => gate.cancel(),
  };
}
