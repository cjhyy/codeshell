/** Connection health only: a long-running task is never given a deadline here. */
import { remotePlatform } from "./platform.js";
const CONNECT_MS = 10_000;
const CHECK_MS = 15_000;
const PROBE_MS = 5_000;

export interface ConnectionLivenessOptions {
  /** How long one read-only probe may stay unanswered. */
  probeTimeoutMs?: number;
  /** Consecutive unanswered probes before the transport is declared dead. */
  maxMissedProbes?: number;
}

/** One instance per socket. Retired sockets and queued background timers cannot
 * change the next connection's state. Any explicit response, including a denied
 * read-only probe, proves transport liveness; it does not grant permission. */
export class ConnectionLiveness {
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  private stopped = false;
  private paused: boolean;
  private ready = false;
  private opened = false;
  private probing = false;
  private missed = 0;
  private readonly probeTimeoutMs: number;
  private readonly maxMissedProbes: number;

  constructor(
    private readonly sendProbe: () => void,
    private readonly expire: () => void,
    paused = false,
    options: ConnectionLivenessOptions = {},
  ) {
    this.paused = paused;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_MS;
    this.maxMissedProbes = Math.max(1, options.maxMissedProbes ?? 1);
    this.arm(CONNECT_MS, () => this.fail());
  }

  connected(): void {
    if (this.stopped) return;
    this.ready = true;
    this.arm(CHECK_MS, () => this.check());
  }

  /** Native pairing/authentication gets its own bounded phase after open. */
  authenticating(): void {
    if (this.stopped || this.ready || this.opened) return;
    this.opened = true;
    this.arm(CONNECT_MS, () => this.fail());
  }

  /** Return whether this frame answered the current single-flight health check. */
  received(): boolean {
    if (this.stopped || this.paused || !this.probing) return false;
    this.probing = false;
    this.missed = 0;
    this.arm(CHECK_MS, () => this.check());
    return true;
  }

  /** Any inbound frame on an authenticated socket proves the transport is alive:
   * it answers an outstanding probe and postpones the next one. */
  activity(): void {
    if (this.stopped || this.paused || !this.ready) return;
    this.probing = false;
    this.missed = 0;
    this.arm(CHECK_MS, () => this.check());
  }

  check(): void {
    if (this.stopped || this.paused || this.probing || !this.ready) return;
    this.probing = true;
    // Arm before send: a synchronous response must be able to clear this timer.
    this.arm(this.probeTimeoutMs, () => this.missedProbe());
    try {
      this.sendProbe();
    } catch {
      this.fail();
    }
  }

  private missedProbe(): void {
    this.missed += 1;
    if (this.missed >= this.maxMissedProbes) {
      this.fail();
      return;
    }
    this.probing = false;
    this.check();
  }

  pause(): void {
    this.paused = true;
    this.probing = false;
    this.missed = 0;
    this.clear();
  }

  resume(): void {
    if (this.stopped) return;
    const wasPaused = this.paused;
    this.paused = false;
    if (this.ready) this.check();
    else if (wasPaused) this.arm(CONNECT_MS, () => this.fail());
  }

  stop(): void {
    this.stopped = true;
    this.probing = false;
    this.clear();
  }

  private clear(): void {
    this.revision++;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(ms: number, run: () => void): void {
    this.clear();
    if (this.stopped || this.paused) return;
    const revision = this.revision;
    this.timer = setTimeout(() => {
      if (this.stopped || this.paused || revision !== this.revision) return;
      this.timer = undefined;
      run();
    }, ms);
  }

  private fail(): void {
    if (this.stopped) return;
    this.stop();
    this.expire();
  }
}

export function connectionPageHidden(): boolean {
  return remotePlatform().isHidden();
}
