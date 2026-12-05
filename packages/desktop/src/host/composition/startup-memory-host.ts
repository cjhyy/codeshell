import { Worker } from "node:worker_threads";
import { dlog } from "../../main/desktop-logger.js";

/** The Host schedules work after readiness. Session enumeration and inference stay off its event loop. */
export class DeferredMemoryRecovery {
  private scheduled = false;
  private timer?: NodeJS.Timeout;
  private worker?: Worker;
  constructor(private readonly url: URL) {}

  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    this.timer = setTimeout(() => {
      try {
        const worker = new Worker(this.url);
        this.worker = worker;
        worker.on("error", (error) =>
          dlog("desktop-host", "memory.startup_failed", { error: error.name }),
        );
        worker.once("exit", () => {
          this.worker = undefined;
        });
        worker.unref();
      } catch (error) {
        dlog("desktop-host", "memory.startup_failed", {
          error: error instanceof Error ? error.name : "Error",
        });
      }
    }, 30_000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.scheduled = true;
    clearTimeout(this.timer);
    const worker = this.worker;
    if (!worker) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void worker.terminate();
      }, 1500);
      worker.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      worker.postMessage("cancel");
    });
  }
}
