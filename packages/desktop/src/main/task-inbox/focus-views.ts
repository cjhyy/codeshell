import type { FocusSummaryInput, FocusSummaryReply } from "../../shared/focus-items.js";

interface View {
  visible(): boolean;
  active: boolean;
  automatic: boolean;
}
interface Batch {
  controller: AbortController;
  views: Set<View>;
  result: Promise<FocusSummaryReply>;
}

export class FocusViews {
  private readonly views = new Map<number, { id: string; view: View }>();
  private readonly batches = new Map<string, Batch>();

  show(windowId: number, id: string, visible: () => boolean) {
    if (this.views.get(windowId)?.id === id) return;
    const existing = this.views.get(windowId);
    if (existing) this.hide(windowId, existing.id);
    this.views.set(windowId, { id, view: { visible, active: true, automatic: false } });
  }

  hide(windowId: number, id: string) {
    const current = this.views.get(windowId);
    if (current?.id !== id) return;
    this.views.delete(windowId);
    current.view.active = false;
    this.abortInvisible();
  }

  dispose() {
    for (const [windowId, { id }] of this.views) this.hide(windowId, id);
  }

  private abortInvisible() {
    for (const batch of this.batches.values()) {
      if (![...batch.views].some((view) => view.active && view.visible())) batch.controller.abort();
    }
  }

  async summarize(
    windowId: number,
    id: string,
    automatic: boolean,
    prepare: () => Promise<FocusSummaryInput>,
    generate: (input: FocusSummaryInput, signal: AbortSignal) => Promise<FocusSummaryReply>,
  ) {
    const current = this.views.get(windowId);
    const available = () =>
      !!current &&
      current === this.views.get(windowId) &&
      current.id === id &&
      current.view.active &&
      current.view.visible();
    if (!current || !available() || (automatic && current.view.automatic)) return null;
    if (automatic) current.view.automatic = true;
    const input = await prepare();
    if (!available()) return null;
    const key = JSON.stringify(input);
    let batch = this.batches.get(key);
    if (!batch || batch.controller.signal.aborted) {
      if (this.batches.size >= 8) return null;
      const controller = new AbortController();
      const views = new Set([current.view]);
      const interval = setInterval(() => this.abortInvisible(), 250);
      interval.unref?.();
      const result = Promise.resolve()
        .then(() => generate(input, controller.signal))
        .finally(() => {
          clearInterval(interval);
          if (this.batches.get(key)?.controller === controller) this.batches.delete(key);
        });
      batch = { controller, views, result };
      this.batches.set(key, batch);
    } else batch.views.add(current.view);
    try {
      const result = await batch.result;
      if (!available() || JSON.stringify(await prepare()) !== key || !available()) return null;
      return result;
    } catch (error) {
      if (!available() || batch.controller.signal.aborted) return null;
      throw error;
    } finally {
      batch.views.delete(current.view);
      this.abortInvisible();
    }
  }
}
