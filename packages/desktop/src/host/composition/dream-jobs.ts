import { Worker } from "node:worker_threads";
import { memoryCwd } from "../../main/desktop-host/memory-reads.js";
import { hostRuntimePath } from "../runtime-path.js";
import type { BusinessGrant } from "./business-calls.js";
import type { MemoryOperations } from "../../shared/memory-contracts.js";

type Dream = MemoryOperations["memory/dream"];
type WorkerReply = { result: Dream["result"] } | { error: string };

/** Manual passes share the user's memory store. Admit one at a time so a
 * queued pass reads the result of the preceding one under its own grant. */
export class HostDreamJobs {
  private readonly shutdown = new AbortController();
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly url: URL,
    private readonly runtimeReady = hostRuntimePath.ready,
  ) {}

  run(input: Dream["input"], grant: BusinessGrant): Promise<Dream["result"]> {
    const signal = AbortSignal.any([grant.signal, this.shutdown.signal]);
    signal.throwIfAborted();
    let worker: Worker | undefined;
    let terminate: NodeJS.Timeout | undefined;
    let cancelled!: (reason: unknown) => void;
    const withdrawn = new Promise<never>((_, reject) => {
      cancelled = reject;
    });
    const abort = () => {
      cancelled(signal.reason);
      if (!worker) return;
      worker.postMessage("cancel");
      // Give the memory pass time to leave its tool call and dispose the Engine.
      // A provider that ignores cancellation cannot keep the Host alive.
      terminate = setTimeout(() => void worker?.terminate(), 1500);
      terminate.unref();
    };
    signal.addEventListener("abort", abort, { once: true });
    const running = this.tail.then(async () => {
      signal.throwIfAborted();
      await Promise.race([this.runtimeReady, withdrawn]);
      signal.throwIfAborted();
      const cwd = await Promise.race([memoryCwd(input), withdrawn]);
      signal.throwIfAborted();
      grant.assertCurrent();
      const thread = new Worker(this.url, {
        workerData: { level: input.level, cwd, permit: grant.permit },
      });
      worker = thread;
      try {
        return await new Promise<Dream["result"]>((resolve, reject) => {
          thread.once("message", (reply: WorkerReply) => {
            if (signal.aborted) reject(signal.reason);
            else if ("error" in reply) reject(new Error(reply.error));
            else resolve(reply.result);
          });
          thread.once("error", reject);
          thread.once("exit", (code) =>
            reject(new Error(`Dream worker exited without a result (${code})`)),
          );
        });
      } finally {
        if (terminate) clearTimeout(terminate);
        await thread.terminate();
        worker = undefined;
      }
    });
    this.tail = running.then(
      () => undefined,
      () => undefined,
    );
    return Promise.race([running, withdrawn]).finally(() =>
      signal.removeEventListener("abort", abort),
    );
  }

  close(): Promise<void> {
    this.shutdown.abort();
    return this.tail;
  }
}
