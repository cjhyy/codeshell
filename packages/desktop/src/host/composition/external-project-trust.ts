import { canonicalKey } from "@cjhyy/code-shell-core/internal";

type Trust = "trusted" | "untrusted" | "unknown";
type Entry = { epoch: AbortController; users: number; writers: number; trusted?: boolean };

/** Cache only roots used by a private runtime port or an outstanding trust write. */
export class ExternalProjectTrust {
  private readonly roots = new Map<string, Entry>();

  constructor(private readonly readStored: (root: string) => Promise<Trust>) {}

  private retain(root: string) {
    const key = canonicalKey(root);
    const entry = this.roots.get(key) ?? { epoch: new AbortController(), users: 0, writers: 0 };
    this.roots.set(key, entry);
    entry.users++;
    let active = true;
    return {
      entry,
      release: () => {
        if (!active) return;
        active = false;
        if (!--entry.users) this.roots.delete(key);
      },
    };
  }

  changing(root: string): () => void {
    const { entry, release } = this.retain(root);
    entry.epoch.abort(new Error("External runtime project trust changed"));
    entry.epoch = new AbortController();
    entry.writers++;
    delete entry.trusted;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      entry.epoch.abort(new Error("External runtime project trust changed"));
      entry.epoch = new AbortController();
      entry.writers--;
      delete entry.trusted;
      release();
    };
  }

  isChanging(root: string) {
    return (this.roots.get(canonicalKey(root))?.writers ?? 0) > 0;
  }

  watch(root: string) {
    const { entry, release } = this.retain(root);
    return {
      release,
      capture: () => {
        const signal = entry.epoch.signal;
        const assertCurrent = () => signal.throwIfAborted();
        return {
          signal,
          assertCurrent,
          trusted: async () => {
            assertCurrent();
            if (entry.writers) return false;
            if (entry.trusted === undefined) {
              const stored = await this.readStored(root);
              assertCurrent();
              entry.trusted = stored === "trusted";
            }
            return entry.trusted;
          },
        };
      },
    };
  }
}
