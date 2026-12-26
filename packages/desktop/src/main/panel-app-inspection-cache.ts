import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { InstalledPanelApp } from "@cjhyy/code-shell-core";
import { panelReadFailed } from "@cjhyy/code-shell-server/panels";

interface Snapshot {
  root: string;
  entries: Map<string, string>;
}

async function identity(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
    throw new Error("Installed Panel App contains an unsafe file");
  // ctime catches same-size in-place writes even if a writer restores mtime.
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function snapshot(root: string, registryPath: string): Promise<Snapshot> {
  if ((await realpath(root)) !== root) throw new Error("Installed Panel App path changed");
  const entries = new Map<string, string>([[registryPath, await identity(registryPath)]]);
  const visit = async (path: string, depth: number) => {
    if (depth > 17 || entries.size > 2002) throw new Error("Installed Panel App is too large");
    entries.set(path, await identity(path));
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child, depth + 1);
      else {
        if (entries.size > 2002) throw new Error("Installed Panel App is too large");
        entries.set(child, await identity(child));
      }
    }
  };
  await visit(root, 0);
  return { root, entries };
}

async function unchanged(value: Snapshot): Promise<boolean> {
  try {
    if ((await realpath(value.root)) !== value.root) return false;
    const entries = [...value.entries];
    // Keep filesystem work bounded even for the largest accepted package.
    for (let offset = 0; offset < entries.length; offset += 32) {
      const same = await Promise.all(
        entries.slice(offset, offset + 32).map(async ([path, expected]) => {
          return (await identity(path)) === expected;
        }),
      );
      if (same.some((match) => !match)) return false;
    }
    return true;
  } catch (error) {
    if (panelReadFailed(error)) throw error;
    return false;
  }
}

/**
 * Reuse a full package inspection only while every file, directory and registry
 * identity is unchanged. This is not a timed authorization cache: callers still
 * check current workspace trust, bindings and revision on every operation.
 * Native launch also retains its independent entry hash verification.
 */
export class PanelAppInspectionCache {
  private readonly entries = new Map<
    string,
    { app: InstalledPanelApp; snapshot: Snapshot; selection: string }
  >();
  private readonly pending = new Map<string, Promise<InstalledPanelApp | undefined>>();

  constructor(
    private readonly options: {
      prepare?(id: string): Promise<unknown>;
      installPath(id: string): string;
      registryPath(): string;
      selectionKey?(id: string): string;
      listInstalled(): Promise<InstalledPanelApp[]>;
      /** Throws when `error` says nothing about the package, such as a file that cannot be read. */
      assertAnswer?(error: unknown): void;
    },
  ) {}

  private selection(id: string): string {
    return JSON.stringify([this.options.installPath(id), this.options.selectionKey?.(id)]);
  }

  async get(id: string): Promise<InstalledPanelApp | undefined> {
    try {
      await this.options.prepare?.(id);
      const selection = this.selection(id);
      const cached = this.entries.get(id);
      if (
        cached &&
        cached.selection === selection &&
        (await unchanged(cached.snapshot)) &&
        this.selection(id) === selection
      )
        return cached.app;
      this.entries.delete(id);
      const key = JSON.stringify([id, selection]);
      let pending = this.pending.get(key);
      if (!pending) {
        pending = this.inspect(id, selection).finally(() => this.pending.delete(key));
        this.pending.set(key, pending);
      }
      const app = await pending;
      return this.selection(id) === selection ? app : undefined;
    } catch (error) {
      this.options.assertAnswer?.(error);
      // Invalid/missing pins and unsafe settings are not a request for latest.
      return undefined;
    }
  }

  private async inspect(id: string, selection: string): Promise<InstalledPanelApp | undefined> {
    // Take the identity snapshot BEFORE inspection, then verify it afterwards:
    // a replacement during inspection must never become a trusted cache entry.
    const before = await snapshot(this.options.installPath(id), this.options.registryPath());
    const app = (await this.options.listInstalled()).find((candidate) => candidate.id === id);
    if (
      !app ||
      app.installPath !== before.root ||
      !(await unchanged(before)) ||
      this.selection(id) !== selection
    )
      return undefined;
    if (this.entries.size >= 32) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(id, { app, snapshot: before, selection });
    return app;
  }
}
