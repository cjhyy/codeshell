import { randomUUID } from "node:crypto";
import { dlog } from "./desktop-logger.js";
import type { CredentialSnapshot } from "@cjhyy/code-shell-core";

/** Run, cancel and other worker inputs preserve their relative order while
 * their predecessor's asynchronous credential snapshot is being prepared. */
export class WorkerCredentialInputs {
  private generation = -1;
  private pending?: Promise<unknown>;
  private queuedBytes = 0;
  private delivering = false;
  private readonly linkDrains = new Map<string, (ok: boolean) => void>();

  retireLinkDrains(): void {
    for (const settle of this.linkDrains.values()) settle(false);
    this.linkDrains.clear();
  }

  acknowledgeLinkDrain(params?: Record<string, unknown>): void {
    const { token, ok } = params ?? {};
    if (typeof token === "string") this.linkDrains.get(token)?.(ok === true);
  }

  async publish(
    generation: number,
    build: () => Promise<CredentialSnapshot>,
    revision: () => number,
    send: (line: string) => boolean,
  ): Promise<void> {
    const unavailable = () => dlog("bridge", "credential_snapshot.unavailable", {});
    await this.snapshot(
      generation,
      async () => {
        try {
          return await build();
        } catch {
          unavailable();
          return { revision: revision(), entries: [] };
        }
      },
      (params) => {
        send(JSON.stringify({ jsonrpc: "2.0", method: "desktop/credentialSnapshot", params }));
      },
    ).catch(unavailable);
  }

  async drainLinks(
    ids: readonly string[],
    workerGeneration: () => number,
    build: () => Promise<CredentialSnapshot>,
    send: (line: string) => boolean,
  ): Promise<void> {
    const generation = workerGeneration();
    const token = randomUUID();
    let settle!: (ok: boolean) => void;
    const acknowledged = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => settle(false), 45_000);
    this.linkDrains.set(token, settle);
    try {
      const sent = this.snapshot(generation, build, (credentials) => {
        if (
          workerGeneration() !== generation ||
          !send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "desktop/linkCleanupDrain",
              params: { token, ids, credentials },
            }),
          )
        )
          settle(false);
      });
      if (
        !(await Promise.race([acknowledged, sent.then(() => acknowledged)])) ||
        workerGeneration() !== generation
      )
        throw new Error("The current worker did not finish draining the Link connections");
    } finally {
      clearTimeout(timer);
      this.linkDrains.delete(token);
    }
  }

  private current(generation: number) {
    if (generation !== this.generation) {
      this.generation = generation;
      this.pending = undefined;
      this.queuedBytes = 0;
    }
  }
  private append<T>(run: () => Promise<T> | T): Promise<T> {
    const work = (this.pending ?? Promise.resolve()).then(run);
    const settled = work.then(
      () => {},
      () => {},
    );
    this.pending = settled;
    void settled.then(() => {
      if (this.pending === settled) this.pending = undefined;
    });
    return work;
  }
  write(generation: number, line: string, send: () => boolean): boolean {
    this.current(generation);
    if (!this.pending || this.delivering) return send();
    const bytes = Buffer.byteLength(line) + 1;
    if (this.queuedBytes + bytes > 16 * 1024 * 1024) return false;
    this.queuedBytes += bytes;
    void this.append(() => {
      if (generation !== this.generation) return;
      this.queuedBytes -= bytes;
      send();
    }).catch(() => {});
    return true;
  }
  snapshot(
    generation: number,
    build: () => Promise<CredentialSnapshot>,
    deliver: (value: CredentialSnapshot) => void,
  ): Promise<void> {
    this.current(generation);
    return this.append(async () => {
      if (generation !== this.generation) return;
      const value = await build();
      if (generation !== this.generation) return;
      this.delivering = true;
      try {
        deliver(value);
      } finally {
        this.delivering = false;
      }
    });
  }
}
