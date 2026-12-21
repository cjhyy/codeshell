import type { SessionSettingsPatch } from "@cjhyy/code-shell-core/session-v2";

/** One queue per physical binding. A send can join the picker's identical pending write. */
export class SessionSettingsQueue {
  private writes = new Map<string, { key: string; done: Promise<void> }>();
  configure(id: string, patch: SessionSettingsPatch, apply: () => Promise<void>) {
    const key = JSON.stringify(patch),
      before = this.writes.get(id);
    if (before?.key === key) return before.done;
    const done = (before?.done.catch(() => {}) ?? Promise.resolve()).then(apply).finally(() => {
      if (this.writes.get(id)?.done === done) this.writes.delete(id);
    });
    this.writes.set(id, { key, done });
    return done;
  }
}
