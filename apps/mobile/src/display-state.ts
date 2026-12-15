/** These are the only display settings written to device storage. */
const choices = {
  grouping: ["time", "project"],
  usageRange: ["30d", "24h", "7d", "all"],
} as const;
export type Preference = keyof typeof choices;
export type Choice<K extends Preference> = (typeof choices)[K][number];

type LocalStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

/** A late read must not undo a tap. Serialize writes even if a page is reopened. */
export function preference<K extends Preference>(storage: LocalStorage, key: K) {
  const name = "codeshell.mobile.display." + key;
  const values: readonly string[] = choices[key];
  let current: Choice<K> | undefined;
  let reading: Promise<Choice<K>> | undefined;
  let writes = Promise.resolve();
  const valid = (value: unknown): value is Choice<K> =>
    typeof value === "string" && values.includes(value);
  return {
    current: () => current,
    restore() {
      if (current !== undefined) return Promise.resolve(current);
      return (reading ??= Promise.resolve()
        .then(() => storage.getItem(name))
        .catch(() => null)
        .then((value) => {
          current ??= valid(value) ? value : (choices[key][0] as Choice<K>);
          return current;
        }));
    },
    choose(value: Choice<K>) {
      if (!valid(value) || current === value) return writes;
      current = value;
      writes = writes.then(() => storage.setItem(name, value)).catch(() => {});
      return writes;
    },
  };
}

// draftAuthority is the authenticated [Host, device] pair from MobileSessionReads.
// A URL or a computer's displayed name alone is not an identity.
export function displayOwner(
  origin: string,
  transport: string,
  environment: string | undefined,
  authority: string | undefined,
) {
  return authority
    ? JSON.stringify([origin, transport, environment ?? null, authority])
    : undefined;
}

export class HostAccessLost extends Error {}
export class WorkbenchCapabilityMissing extends HostAccessLost {}

/** One mounted connection. No global registry or disk backing. No input or action state. */
export class DisplayStore {
  private readonly values = new Map<string, { at: number; value: unknown }>();
  private readonly reads = new Map<string, Promise<unknown>>();
  constructor(
    readonly owner?: string,
    private readonly now: () => number = Date.now,
  ) {}
  get<T>(key: string): T | undefined {
    const entry = this.values.get(key);
    if (!entry) return;
    if (this.now() - entry.at >= 60000) {
      this.values.delete(key);
      return;
    }
    return entry.value as T;
  }
  remember(key: string, value: unknown) {
    if (!this.owner) return;
    this.values.delete(key);
    if (this.values.size >= 12) this.values.delete(this.values.keys().next().value!);
    this.values.set(key, { at: this.now(), value });
  }
  forget(key: string) {
    this.values.delete(key);
  }
  clear() {
    this.values.clear();
    this.reads.clear();
  }
  read<T>(key: string, load: () => Promise<T>): Promise<T> {
    if (!this.owner) return load();
    const running = this.reads.get(key);
    if (running) return running as Promise<T>;
    const next = load().finally(() => {
      if (this.reads.get(key) === next) this.reads.delete(key);
    });
    this.reads.set(key, next);
    return next;
  }
}
