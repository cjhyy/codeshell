import { isExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import type { ExternalRuntimeSessionView } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

type View = Pick<
  ExternalRuntimeSessionView,
  "live" | "running" | "runActive" | "queuedAtTerminal"
>;

/**
 * A Session whose saved model is native has no more use for its external runtime.
 * Only a committed model decides that, whichever client wrote it, and the turn
 * the runtime is still working on finishes first.
 */
export class RetiredRuntimes {
  private readonly waiting = new Set<string>();
  private readonly stopping = new Map<string, Promise<void>>();

  constructor(
    private readonly runtimes: {
      view(id: string): View | undefined;
      stop(id: string): Promise<void>;
      failed(id: string, error: unknown): void;
    },
  ) {}

  /** Resolves once an idle runtime is gone, so the next native turn finds none. */
  async modelSaved(id: string, model: string | undefined): Promise<void> {
    if (model === undefined || isExternalRuntimeModelKey(model)) {
      this.waiting.delete(id);
      return;
    }
    if (!this.runtimes.view(id)?.live) return;
    this.waiting.add(id);
    await this.changed(id);
  }

  /** The runtime's state moved; `modelSaved` may have been waiting for that. */
  async changed(id: string): Promise<void> {
    if (!this.waiting.has(id)) return;
    const view = this.runtimes.view(id);
    if (!view?.live) {
      this.waiting.delete(id);
      return;
    }
    if (view.running || view.runActive || view.queuedAtTerminal > 0) return;
    let stop = this.stopping.get(id);
    if (!stop) {
      stop = this.runtimes
        .stop(id)
        .catch((error) => this.runtimes.failed(id, error))
        .finally(() => this.stopping.delete(id));
      this.stopping.set(id, stop);
      // One attempt per saved model: a runtime that will not stop is not asked in a loop.
      this.waiting.delete(id);
    }
    await stop;
  }
}
