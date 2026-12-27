/**
 * LSP Server Manager — manages lifecycle of language server instances.
 * Lazy initialization: servers start only when needed.
 */

import { LSPClient } from "./client.js";
import { BUILTIN_LSP_SERVERS, type LSPServerConfig } from "./servers.js";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { rootUriToPath } from "./root-path.js";

type ServerState = "stopped" | "starting" | "ready" | "error";

export interface LSPServerAccess {
  /** The server's whole environment; without one it inherits this process's. */
  env?: NodeJS.ProcessEnv;
  /** Whether servers may still run here. Asked again for as long as one does. */
  trusted?: () => boolean;
}

/** How soon a running server follows a trust decision that no call reports. */
const TRUST_CHECK_MS = 2_000;

interface ManagedServer {
  config: LSPServerConfig;
  client: LSPClient | undefined;
  state: ServerState;
  error?: string;
  starting?: Promise<LSPClient | undefined>;
}

export class LSPServerManager {
  private servers = new Map<string, ManagedServer>();
  private rootUri: string;
  private stopping: Promise<void> | undefined;
  private trusted: LSPServerAccess["trusted"];
  private trustCheck: ReturnType<typeof setInterval> | undefined;

  constructor(cwd: string) {
    this.rootUri = pathToFileURL(cwd).href;

    // Register all built-in servers
    for (const config of BUILTIN_LSP_SERVERS) {
      this.servers.set(config.name, { config, client: undefined, state: "stopped" });
    }
  }

  /**
   * Get or start a language server by name.
   */
  async getClient(
    serverName: string,
    { env, trusted }: LSPServerAccess = {},
  ): Promise<LSPClient | undefined> {
    if (this.stopping) return undefined;
    const managed = this.servers.get(serverName);
    if (!managed) return undefined;
    this.followTrust(trusted);

    if (managed.state === "ready" && managed.client?.isAlive) {
      return managed.client;
    }

    if (managed.starting) return managed.starting;
    const starting = this.startServer(serverName, env);
    managed.starting = starting;
    try {
      return await starting;
    } finally {
      if (managed.starting === starting) managed.starting = undefined;
    }
  }

  /** A server keeps running the project's code between calls, so it has to stop by itself. */
  private followTrust(trusted: LSPServerAccess["trusted"]): void {
    this.trusted = trusted;
    if (!trusted || this.trustCheck) return;
    this.trustCheck = setInterval(() => {
      if (this.trusted?.() === false) void this.shutdownAll().catch(() => undefined);
    }, TRUST_CHECK_MS);
    this.trustCheck.unref();
  }

  /**
   * Start a specific language server.
   */
  private async startServer(name: string, env?: NodeJS.ProcessEnv): Promise<LSPClient | undefined> {
    const managed = this.servers.get(name);
    if (!managed) return undefined;

    // Check if command is available
    if (!isCommandAvailable(managed.config.command, env)) {
      managed.state = "error";
      managed.error = `${managed.config.command} not found. Install: ${managed.config.installHint}`;
      return undefined;
    }

    managed.state = "starting";
    managed.error = undefined;
    const client = new LSPClient(
      managed.config.command,
      managed.config.args,
      rootUriToPath(this.rootUri),
      env,
    );
    managed.client = client;
    client.on("failure", (error: Error) => {
      if (managed.client !== client) return;
      managed.state = "error";
      managed.error = error.message;
    });
    try {
      await client.start();
      if (managed.client !== client) {
        await client.shutdown();
        return undefined;
      }
      await client.initialize(this.rootUri);
      // Shutdown can retire a startup while initialize is in flight.
      if (managed.client !== client) {
        await client.shutdown();
        return undefined;
      }
      managed.state = "ready";
      return client;
    } catch (err) {
      if (managed.client === client) {
        managed.state = "error";
        managed.error = (err as Error).message;
        managed.client = undefined;
      }
      await client.shutdown();
      return undefined;
    }
  }

  /**
   * Check if any LSP server is connected.
   */
  isConnected(): boolean {
    for (const server of this.servers.values()) {
      if (server.state === "ready" && server.client?.isAlive) return true;
    }
    return false;
  }

  /**
   * List server statuses.
   */
  listServers(): Array<{ name: string; language: string; state: ServerState; error?: string }> {
    return [...this.servers.values()].map((s) => ({
      name: s.config.name,
      language: s.config.language,
      state: s.state,
      error: s.error,
    }));
  }

  /**
   * Shutdown all servers.
   */
  shutdownAll(): Promise<void> {
    // Fence new starts for the entire sweep, including while a previous
    // server's shutdown handshake is pending. Registry eviction must not leave
    // a replacement process in a manager that no longer has an owner.
    if (!this.stopping) {
      this.stopping = Promise.resolve()
        .then(() => this.stopServers())
        .finally(() => {
          this.stopping = undefined;
        });
    }
    return this.stopping;
  }

  private async stopServers(): Promise<void> {
    clearInterval(this.trustCheck);
    this.trustCheck = undefined;
    for (const server of this.servers.values()) {
      const client = server.client;
      server.state = "stopped";
      server.client = undefined;
      if (client) {
        try {
          await client.shutdown();
        } catch {
          // Force killed
        }
      }
    }
  }
}

export function isCommandAvailable(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  const hasPathSeparator = trimmed.includes("/") || trimmed.includes("\\");
  // A bare command with whitespace is not executable via spawn(command, args)
  // anyway. Reject it up front so a configured command can never be interpreted
  // as shell syntax such as `pylsp; touch /tmp/pwned`.
  if (!hasPathSeparator && /\s/.test(trimmed)) return false;

  if (hasPathSeparator) {
    return candidateCommandNames(trimmed, env).some(isExecutableFile);
  }

  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of candidateCommandNames(trimmed, env)) {
      if (isExecutableFile(join(dir, name))) return true;
    }
  }
  return false;
}

function candidateCommandNames(command: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32" || extname(command)) return [command];
  const pathext = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean);
  return [command, ...pathext.map((extension) => `${command}${extension}`)];
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * One manager per workspace root.
 *
 * This used to be a single process-wide singleton that only existed if some host
 * called `initializeLSPManager()` — and NO host ever did. The `LSP` tool was
 * registered and advertised to the agent, but its first act is
 * `getLSPManager()`, so every invocation returned "LSP is not initialized".
 * The capability was dead on arrival in every product surface.
 *
 * Keying by root also fixes the design problem behind the singleton: an agent
 * can work across several workspaces in one process (worktrees, sub-agents), and
 * a language server is rooted at exactly one directory.
 */
const managers = new Map<string, LSPServerManager>();
/**
 * Use order, as a monotonic counter rather than a clock.
 *
 * `Date.now()` has millisecond resolution, so several workspaces touched in the
 * same tick would tie and the LRU sort would pick an arbitrary victim — possibly
 * the one being actively used.
 */
const useOrder = new Map<string, number>();
let useTick = 0;

/**
 * Most workspaces to keep language servers alive for at once.
 *
 * Per-workspace managers removed the single-cwd bug, but replaced it with a map
 * that only ever grows: a long-lived Desktop session that touches many
 * worktrees would accumulate a language server per root. Evicting the
 * least-recently-used keeps the process bounded — an evicted workspace simply
 * pays a cold start the next time it is used.
 */
const MAX_LIVE_WORKSPACES = 4;

export function initializeLSPManager(cwd: string): LSPServerManager {
  useOrder.set(cwd, ++useTick);
  const existing = managers.get(cwd);
  if (existing) return existing;
  const created = new LSPServerManager(cwd);
  managers.set(cwd, created);
  evictLeastRecentlyUsed();
  return created;
}

/** Shut down the oldest workspaces once the live set exceeds its cap. */
function evictLeastRecentlyUsed(): void {
  if (managers.size <= MAX_LIVE_WORKSPACES) return;
  const ordered = [...managers.keys()].sort(
    (left, right) => (useOrder.get(left) ?? 0) - (useOrder.get(right) ?? 0),
  );
  for (const cwd of ordered.slice(0, managers.size - MAX_LIVE_WORKSPACES)) {
    const manager = managers.get(cwd);
    managers.delete(cwd);
    useOrder.delete(cwd);
    // Fire-and-forget: eviction must not make the caller wait on a shutdown
    // handshake with a server it is no longer using.
    void manager?.shutdownAll().catch(() => undefined);
  }
}

/**
 * Manager for `cwd`, creating it on first use.
 *
 * Lazy by design: spawning language servers eagerly at startup would cost every
 * session a process it may never use. Callers that only want to observe existing
 * state pass `{ create: false }`.
 */
export function getLSPManager(
  cwd?: string,
  options: { create?: boolean } = {},
): LSPServerManager | undefined {
  if (cwd === undefined) {
    // Back-compat for callers with no workspace context: return the sole manager
    // when exactly one exists, otherwise nothing (ambiguous).
    return managers.size === 1 ? [...managers.values()][0] : undefined;
  }
  const existing = managers.get(cwd);
  if (existing) {
    // Refresh recency on READ too — a workspace being actively used must not be
    // the LRU victim just because it was created long ago.
    useOrder.set(cwd, ++useTick);
    return existing;
  }
  if (options.create === false) return undefined;
  return initializeLSPManager(cwd);
}

/** Shut down and forget one workspace's servers (session/workspace teardown). */
export async function shutdownLSPManager(cwd: string): Promise<void> {
  const manager = managers.get(cwd);
  if (!manager) return;
  managers.delete(cwd);
  useOrder.delete(cwd);
  await manager.shutdownAll();
}

/** Shut down every workspace's servers (process teardown). */
export async function shutdownAllLSPManagers(): Promise<void> {
  const all = [...managers.values()];
  managers.clear();
  useOrder.clear();
  await Promise.all(all.map((manager) => manager.shutdownAll()));
}
