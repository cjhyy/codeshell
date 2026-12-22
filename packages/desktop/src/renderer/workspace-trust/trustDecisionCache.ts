/**
 * Last trust decision this renderer actually read from (or wrote to) Main,
 * per project root.
 *
 * Main remains the only authority that enforces trust. This cache only lets
 * the gate stay quiet when a re-read of an already-decided project fails (for
 * example a slow Host timing out): it never turns an unknown project or a read
 * failure into a trusted one, and a successful read always replaces it.
 */
export type KnownTrustLevel = "trusted" | "untrusted";

const STORAGE_KEY = "codeshell.trustDecisionCache";
const MAX_ENTRIES = 200;

/** Only used when localStorage itself is unavailable. */
let memory: Map<string, KnownTrustLevel> | null = null;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

// Storage is read on every use, so clearing it (or another window updating it)
// is never shadowed by a stale in-memory copy.
function load(): Map<string, KnownTrustLevel> {
  const store = storage();
  if (!store) return (memory ??= new Map());
  const entries = new Map<string, KnownTrustLevel>();
  try {
    const raw = store.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [path, level] of Object.entries(parsed as Record<string, unknown>)) {
        // Unreadable entries are skipped individually, never trusted.
        if (level === "trusted" || level === "untrusted") entries.set(path, level);
      }
    }
  } catch {
    /* A corrupt cache only means no known state; the gate asks normally. */
  }
  return entries;
}

function save(entries: Map<string, KnownTrustLevel>): void {
  const store = storage();
  if (!store) {
    memory = entries;
    return;
  }
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* Best effort: without a stored decision the gate simply asks again. */
  }
}

export function knownTrustLevel(path: string): KnownTrustLevel | undefined {
  return load().get(path);
}

/** Record a level Main returned or accepted. "unknown" forgets the root. */
export function rememberTrustLevel(path: string, level: KnownTrustLevel | "unknown"): void {
  const entries = load();
  if (level === "unknown") {
    if (!entries.delete(path)) return;
  } else {
    if (entries.get(path) === level) return;
    entries.delete(path);
    entries.set(path, level);
    while (entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }
  save(entries);
}

/**
 * Whether a failed read may keep the gate closed: only when the last known
 * decision for this root would not have opened it anyway.
 */
export function failedReadCanStayQuiet(
  known: KnownTrustLevel | undefined,
  promptWhenUntrusted: boolean,
): boolean {
  if (known === "trusted") return true;
  return known === "untrusted" && !promptWhenUntrusted;
}

/** Test-only: drop the fallback copy used when storage is unavailable. */
export function resetTrustDecisionCacheForTests(): void {
  memory = null;
}
