import { createContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { isDomainShapedFirstSegment } from "./remarkPathLinks";

/** Lexical identity only. The Session file service still checks the actual
 * mount, traversal, symlinks and regular file status. */
function relativeFile(cwd: string, path: string): string | null {
  if (typeof path !== "string" || !path || path.includes("\0") || path.endsWith("/")) return null;
  const windows = /^[a-z]:[\\/]/i.test(cwd);
  const root = (windows ? cwd.replaceAll("\\", "/") : cwd).replace(/\/+$/, "");
  let file = windows ? path.replaceAll("\\", "/") : path;
  if (file.startsWith("//") || file.endsWith("/") || file.includes("\\")) return null;
  if (file.startsWith(root + "/")) file = file.slice(root.length + 1);
  else if (file.startsWith("/") || file.includes(":")) return null;
  const parts: string[] = [];
  for (const part of file.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) return null;
    } else parts.push(part);
  }
  if (!parts.length) return null;
  return parts.join(windows ? "\\" : "/");
}

type Listener = () => void;
const empty: readonly string[] = [];
const maxCandidates = 16;
/** One mounted conversation (or standalone answer). Only same-name consumers
 * subscribe, and only while the filename is actually on screen. */
export class ChatFilePaths {
  private counts = new Map<string, Map<string, number>>();
  private snapshots = new Map<string, readonly string[]>();
  private listeners = new Map<string, Set<Listener>>();

  readonly identity: string;
  constructor(
    readonly sessionId: string,
    readonly rootId: string,
    readonly cwd: string,
    historyKey?: string,
  ) {
    this.identity = JSON.stringify([sessionId, rootId, cwd, historyKey]);
  }

  register(path: string) {
    const file = relativeFile(this.cwd, path);
    if (!file) return;
    const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
    const adjust = (delta: number) => {
      const paths = this.counts.get(name) ?? new Map<string, number>();
      const before = paths.size;
      const count = (paths.get(file) ?? 0) + delta;
      if (count) paths.set(file, count);
      else paths.delete(file);
      if (before === paths.size) return;
      if (paths.size) {
        this.counts.set(name, paths);
        this.snapshots.set(name, paths.size > maxCandidates ? empty : [...paths.keys()]);
      } else {
        this.counts.delete(name);
        this.snapshots.delete(name);
      }
      this.listeners.get(name)?.forEach((notify) => notify());
    };
    adjust(1);
    return () => adjust(-1);
  }

  candidates(name: string) {
    return this.snapshots.get(name) ?? empty;
  }

  subscribe(name: string, notify: Listener) {
    const listeners = this.listeners.get(name) ?? new Set<Listener>();
    this.listeners.set(name, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) this.listeners.delete(name);
    };
  }

  private pending = new WeakMap<
    readonly string[],
    { generation: number; result: Promise<string | null> }
  >();

  // Coalesce repeated names at render time. Clicks always revalidate.
  lookup(paths: readonly string[], generation: number) {
    const pending = this.pending.get(paths);
    if (pending?.generation === generation) return pending.result;
    const result = this.unique(paths);
    this.pending.set(paths, { generation, result });
    void result.finally(() => {
      if (this.pending.get(paths)?.result === result) this.pending.delete(paths);
    });
    return result;
  }

  async unique(paths: readonly string[]): Promise<string | null> {
    try {
      const present = await Promise.all(
        paths.map((path) => window.codeshell.sessionFileExists(this.sessionId, this.rootId, path)),
      );
      const matches = paths.filter((_, index) => present[index] === true);
      return matches.length === 1 ? matches[0]! : null;
    } catch {
      return null;
    }
  }
}

export const ChatFilePathsContext = createContext<ChatFilePaths | null>(null);

export function useChatFilePaths(
  sessionId?: string | null,
  rootId?: string | null,
  cwd?: string | null,
  historyKey?: string,
) {
  return useMemo(
    () =>
      sessionId && rootId && cwd && /^(?:\/|[a-z]:[\\/])/i.test(cwd)
        ? new ChatFilePaths(sessionId, rootId, cwd, historyKey)
        : null,
    [sessionId, rootId, cwd, historyKey],
  );
}

export function useMention(paths: ChatFilePaths | null, path: string | undefined) {
  const source = useRef<{ path: string; identity: string } | null>(null);
  useLayoutEffect(() => {
    if (!paths || !path?.includes("/") || isDomainShapedFirstSegment(path.split("/")[0]!)) return;
    // An unchanged relative citation on screen across a checkout switch
    // cannot vouch for a file under the new root.
    if (source.current?.path === path && source.current.identity !== paths.identity) return;
    source.current = { path, identity: paths.identity };
    return paths.register(path);
  }, [paths, path]);
}

export function useCandidates(paths: ChatFilePaths | null, name: string) {
  return useSyncExternalStore(
    useMemo(
      () => (notify: Listener) => paths?.subscribe(name, notify) ?? (() => {}),
      [paths, name],
    ),
    () => paths?.candidates(name) ?? empty,
    () => empty,
  );
}

type Changes = readonly { path: string; origin?: unknown }[];
/** Reconcile immutable groups by reference. A stream delta does not re-index
 * paths. A retained group never becomes evidence for a different checkout. */
export function useChangedFiles(paths: ChatFilePaths | null, groups: readonly Changes[]) {
  const owners = useRef(new WeakMap<Changes, string>());
  const active = useMemo(() => new Map<Changes, () => void>(), [paths]);
  useLayoutEffect(() => {
    if (!paths) return;
    const key = paths.identity;
    const current = new Set(groups);
    for (const [group, remove] of active) {
      if (current.has(group)) continue;
      remove();
      active.delete(group);
    }
    for (const group of current) {
      if (active.has(group)) continue;
      const owner = owners.current.get(group);
      if (owner && owner !== key) continue;
      owners.current.set(group, key);
      const releases = group.map((file) => (file.origin ? undefined : paths.register(file.path)));
      active.set(group, () => releases.forEach((release) => release?.()));
    }
  }, [paths, groups, active]);
}
