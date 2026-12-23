import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

/**
 * Display choices remembered per approved [computer, device] identity: the Mimi character id
 * last confirmed by that computer and the session drawer's explicit source filter. Nothing
 * else is written: no session, model, path, approval, input, token or Host response.
 *
 * Disk holds one versioned key. Each identity is a SHA-256 digest of displayOwner(), never
 * the identity, address or path itself. At most PAIRED_DISPLAY_SCOPES identities are kept.
 * A failed digest or read keeps that identity in memory only for this run: a value that
 * could not be read is never overwritten.
 */
export const PAIRED_DISPLAY_KEY = "codeshell.mobile.paired.v1";
export const PAIRED_DISPLAY_SCOPES = 8;
/** The Mimi settings row carrying the desktop character (GET and PUT views). */
export const MIMI_APPEARANCE_FIELD = "presence.appearance";

const APPEARANCES = ["mimi-sprite", "shiro-sprite", "maki-sprite"] as const;
const PROVIDERS = ["all", "codeshell", "claude", "codex"] as const;
export type PairedAppearance = (typeof APPEARANCES)[number];
export type DrawerSource = { provider: (typeof PROVIDERS)[number]; external: boolean };
export const DEFAULT_DRAWER_SOURCE: DrawerSource = Object.freeze({
  provider: "all",
  external: true,
});

export type PairedStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};
/** Resolves the lowercase hex SHA-256 of `text`. */
export type PairedDigest = (text: string) => Promise<string>;

export type PairedSnapshot = {
  /** Undefined shows the default portrait, exactly like a Host without `appearance`. */
  appearance?: PairedAppearance;
  source: DrawerSource;
  /** Disk has been consulted (or was unavailable) for this identity. */
  restored: boolean;
  /** `appearance` is final for now: restored, or answered by this computer in this run. */
  appearanceReady: boolean;
};

export function pairedAppearance(value: unknown): PairedAppearance | undefined {
  return typeof value === "string" && (APPEARANCES as readonly string[]).includes(value)
    ? (value as PairedAppearance)
    : undefined;
}

/** External CLI filters survive only while external sessions are on; otherwise "all". */
export function drawerSource(value: unknown): DrawerSource | undefined {
  if (!value || typeof value !== "object") return;
  const { provider, external } = value as Record<string, unknown>;
  if (typeof external !== "boolean" || typeof provider !== "string") return;
  if (!(PROVIDERS as readonly string[]).includes(provider)) return;
  const cli = provider === "claude" || provider === "codex";
  return { provider: cli && !external ? "all" : (provider as DrawerSource["provider"]), external };
}

type Fields = { appearance?: PairedAppearance; source?: DrawerSource };
type Field = keyof Fields;
const FIELDS: readonly Field[] = ["appearance", "source"];
const DIGEST = /^[0-9a-f]{64}$/;
const EMPTY: PairedSnapshot = Object.freeze({
  source: DEFAULT_DRAWER_SOURCE,
  restored: false,
  appearanceReady: false,
});

function encode(fields: Fields) {
  const entry: Record<string, string | boolean> = {};
  if (fields.appearance) entry.appearance = fields.appearance;
  if (fields.source && (fields.source.provider !== "all" || !fields.source.external)) {
    entry.provider = fields.source.provider;
    entry.external = fields.source.external;
  }
  return Object.keys(entry).length ? entry : undefined;
}
function decode(value: unknown): Fields {
  if (!value || typeof value !== "object") return {};
  return {
    appearance: pairedAppearance((value as { appearance?: unknown }).appearance),
    source: drawerSource(value),
  };
}
const same = (a: Fields[Field], b: Fields[Field]) => JSON.stringify(a) === JSON.stringify(b);

class Scope {
  constructor(readonly owner: string) {}
  values: Fields = {};
  /** Fields set by a tap or a Host confirmation in this run: disk never overrides them. */
  readonly decided = new Set<Field>();
  digest?: string | null;
  merged = false;
  ready?: Promise<void>;
  snapshot: PairedSnapshot = EMPTY;
  readonly listeners = new Set<() => void>();
  /** Appearance reads are ordered by start: an older reply never replaces a newer answer. */
  issued = 0;
  answered = 0;
  /** Bumped by forget: answers begun before it are void. */
  generation = 0;
}

export class PairedDisplayStore {
  private readonly scopes = new Map<string, Scope>();
  /** digest → stored fields, most recently written first. */
  private disk = new Map<string, Fields>();
  private loading?: Promise<void>;
  private writable = false;
  private wiped = false;
  /** Last text known to be on disk; undefined when unknown. */
  private written?: string | null;
  private queued = false;
  private writes = Promise.resolve();

  constructor(
    private readonly storage: PairedStorage,
    private readonly digest: PairedDigest,
  ) {}

  scope(owner: string): Scope {
    let scope = this.scopes.get(owner);
    if (scope) return scope;
    this.scopes.set(owner, (scope = new Scope(owner)));
    // Memory is bounded too. A dropped identity reloads from disk, which already holds
    // every change (including a forget) that this run made.
    for (const [key, old] of this.scopes) {
      if (this.scopes.size <= PAIRED_DISPLAY_SCOPES) break;
      if (old !== scope && !old.listeners.size) this.scopes.delete(key);
    }
    return scope;
  }

  /** Consult disk once per identity. Local answers that arrive first keep precedence. */
  restore(owner: string): Promise<void> {
    const scope = this.scope(owner);
    return (scope.ready ??= (async () => {
      const digest = await Promise.resolve()
        .then(() => this.digest(PAIRED_DISPLAY_KEY + "\n" + owner))
        .catch(() => null);
      scope.digest = typeof digest === "string" && DIGEST.test(digest) ? digest : null;
      await this.load();
      const stored = scope.digest && this.writable ? this.disk.get(scope.digest) : undefined;
      for (const field of FIELDS)
        if (!scope.decided.has(field) && stored?.[field] !== undefined)
          scope.values = { ...scope.values, [field]: stored[field] };
      scope.merged = true;
      this.save(scope);
      this.emit(scope);
    })());
  }

  get(owner: string): PairedSnapshot {
    return this.scope(owner).snapshot;
  }

  subscribe(owner: string, listener: () => void) {
    const { listeners } = this.scope(owner);
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }

  chooseSource(owner: string, value: unknown) {
    const source = drawerSource(value);
    if (source) this.set(this.scope(owner), "source", source);
  }

  /** Call when a GET starts; pass its `appearance` (absent or unknown → default) to the result. */
  beginAppearanceRead(owner: string) {
    const scope = this.scope(owner);
    const token = ++scope.issued;
    return (appearance: unknown) => {
      if (token <= scope.answered) return;
      scope.answered = token;
      this.set(scope, "appearance", pairedAppearance(appearance));
    };
  }

  /**
   * Call when a settings PUT starts; pass the confirmed value once it succeeds. It outranks
   * every read begun before the confirmation, and is void if the identity was forgotten.
   */
  beginAppearanceWrite(owner: string) {
    const scope = this.scope(owner);
    const generation = scope.generation;
    return (appearance: unknown) => {
      if (scope.generation === generation && this.scopes.get(owner) === scope)
        this.beginAppearanceRead(owner)(appearance);
    };
  }

  /** A confirmed PUT for an identity known to be current. */
  confirmAppearance(owner: string, appearance: unknown) {
    this.beginAppearanceWrite(owner)(appearance);
  }

  /** Revoked or forgotten identity: drop memory and its disk entry; in-flight reads are void. */
  forget(owner: string): Promise<void> {
    const scope = this.scope(owner);
    this.reset(scope);
    this.save(scope);
    return this.restore(owner).then(() => this.flush());
  }

  /** Sign-out: every identity, including entries this run could not attribute. */
  forgetAll(): Promise<void> {
    for (const scope of this.scopes.values()) this.reset(scope);
    this.wiped = true;
    this.disk.clear();
    this.persist();
    return this.flush();
  }

  /** Resolves after every queued disk write. */
  flush(): Promise<void> {
    return this.writes;
  }

  private reset(scope: Scope) {
    scope.values = {};
    for (const field of FIELDS) scope.decided.add(field);
    scope.answered = ++scope.issued;
    scope.generation++;
    this.emit(scope);
  }

  private set<F extends Field>(scope: Scope, field: F, value: Fields[F]) {
    if (this.scopes.get(scope.owner) !== scope) return; // Evicted: a fresh scope took over.
    scope.decided.add(field);
    if (same(scope.values[field], value)) return;
    scope.values = { ...scope.values, [field]: value };
    this.save(scope);
    this.emit(scope);
  }

  private emit(scope: Scope) {
    scope.snapshot = {
      appearance: scope.values.appearance,
      source: scope.values.source ?? DEFAULT_DRAWER_SOURCE,
      restored: scope.merged,
      appearanceReady: scope.merged || scope.decided.has("appearance"),
    };
    for (const listener of [...scope.listeners]) listener();
  }

  private save(scope: Scope) {
    if (!scope.merged || !scope.digest || !(this.writable || this.wiped)) return;
    if (this.scopes.get(scope.owner) !== scope) return;
    const entry = encode(scope.values);
    const before = JSON.stringify(encode(this.disk.get(scope.digest) ?? {}));
    if (JSON.stringify(entry) === before) return;
    this.disk.delete(scope.digest);
    if (entry) this.disk = new Map([[scope.digest, decode(entry)], ...this.disk]);
    for (const digest of [...this.disk.keys()].slice(PAIRED_DISPLAY_SCOPES))
      this.disk.delete(digest);
    this.persist();
  }

  private load() {
    return (this.loading ??= Promise.resolve()
      .then(() => this.storage.getItem(PAIRED_DISPLAY_KEY))
      .then(
        (text) => {
          this.written = text;
          if (this.wiped) return;
          let data: unknown;
          try {
            data = text === null ? { v: 1 } : JSON.parse(text);
          } catch {
            data = undefined; // Our own key, unreadable: start over.
          }
          const { v, scopes } = (data ?? {}) as { v?: unknown; scopes?: unknown };
          // Another version under this key is not ours to rewrite.
          if (v !== undefined && v !== 1) return;
          this.writable = true;
          if (!Array.isArray(scopes)) return;
          for (const item of scopes.slice(0, PAIRED_DISPLAY_SCOPES)) {
            if (!Array.isArray(item) || typeof item[0] !== "string" || !DIGEST.test(item[0]))
              continue;
            const fields = decode(item[1]);
            if (encode(fields) && !this.disk.has(item[0])) this.disk.set(item[0], fields);
          }
        },
        () => {
          // Unavailable storage: memory only, and nothing on disk is overwritten.
        },
      ));
  }

  private serialize() {
    const scopes = [...this.disk].map(([digest, fields]) => [digest, encode(fields)]);
    return scopes.length ? JSON.stringify({ v: 1, scopes }) : null;
  }

  /** One pending write at a time; it stores whatever memory holds when it runs. */
  private persist() {
    if (this.queued) return;
    this.queued = true;
    this.writes = this.writes.then(async () => {
      await this.load();
      this.queued = false;
      if (!this.writable && !this.wiped) return;
      const text = this.serialize();
      if (text === this.written) return;
      try {
        if (text === null) await this.storage.removeItem(PAIRED_DISPLAY_KEY);
        else await this.storage.setItem(PAIRED_DISPLAY_KEY, text);
        this.written = text;
      } catch {
        this.written = undefined; // Unknown now; keep using memory, retry on the next change.
      }
    });
  }
}

/**
 * Pass the displayOwner() of an authenticated, authorized connection, or undefined while
 * unverified or disconnected (which shows defaults without touching disk). The callbacks
 * never change. An answer is applied only to the identity shown when its request began,
 * and only if that showing has not ended since: A → B → A voids replies begun under the
 * first A.
 */
export function usePairedDisplayStore(store: PairedDisplayStore, owner: string | undefined) {
  const shown = useRef({ owner, epoch: 0 });
  useLayoutEffect(() => {
    if (shown.current.owner !== owner) shown.current = { owner, epoch: shown.current.epoch + 1 };
  }, [owner]);
  useEffect(() => {
    if (owner) void store.restore(owner);
  }, [store, owner]);
  const subscribe = useCallback(
    (listener: () => void) => (owner ? store.subscribe(owner, listener) : () => {}),
    [store, owner],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => (owner ? store.get(owner) : EMPTY),
    () => EMPTY,
  );
  const chooseSource = useCallback(
    (value: DrawerSource) => {
      if (shown.current.owner) store.chooseSource(shown.current.owner, value);
    },
    [store],
  );
  const bind = useCallback((begin: (owner: string) => (appearance: unknown) => void) => {
    const at = shown.current;
    if (!at.owner) return () => {};
    const settle = begin(at.owner);
    return (appearance: unknown) => {
      if (shown.current === at) settle(appearance);
    };
  }, []);
  /** Call before a GET; pass the appearance it returned (absent or unknown → default). */
  const beginAppearanceRead = useCallback(
    () => bind((owner) => store.beginAppearanceRead(owner)),
    [store, bind],
  );
  /** Call before a settings PUT; pass the value it confirmed. Never call it on failure. */
  const beginAppearanceWrite = useCallback(
    () => bind((owner) => store.beginAppearanceWrite(owner)),
    [store, bind],
  );
  return { ...snapshot, chooseSource, beginAppearanceRead, beginAppearanceWrite };
}
