import type { CredentialAccess } from "../credentials/access.js";
import {
  expandPath,
  resolveSandboxBackend,
  type SandboxBackend,
  type SandboxConfig,
  type SandboxMode,
} from "../tool-system/sandbox/index.js";
import { resolveSandboxConfig, type SettingsSandbox } from "./sandbox-config.js";
import { sandboxCacheKey } from "./sandbox-cache-key.js";
import type { EngineRuntime } from "./runtime.js";
import type { EngineConfig } from "./types.js";
import { canonicalKey, canonicalPath } from "../workspace/canonical-key.js";
import type { WorkspaceContext } from "../workspace/workspace-context.js";
import { SandboxUnavailableError } from "../exceptions.js";
import { isProjectTrusted } from "../settings/project-trust.js";

type EnvironmentSettings = {
  get(): unknown;
  projectSandboxLimit?(cwd: string): SettingsSandbox | undefined;
  getForScope(scope: "managed" | "user" | "project", cwd?: string): unknown;
};

export interface RunEnvironmentResolverDeps {
  config: () => EngineConfig;
  settings: () => EnvironmentSettings;
  credentialAccess: Pick<CredentialAccess, "envExposures">;
  runtime?: Pick<EngineRuntime, "resolveSandbox">;
  resolveBackend?: (config: SandboxConfig, cwd: string) => Promise<SandboxBackend>;
}

export interface RunEnvironmentInput {
  sandboxMode?: SandboxMode;
  cwd: string;
  workspaceContext: WorkspaceContext;
}

function appendWorkspaceRoots(config: SandboxConfig, run: RunEnvironmentInput): SandboxConfig {
  const writableRoots: string[] = [];
  const seen = new Set<string>();
  // Key configured roots after placeholder expansion so `${workspace}` wins
  // over the equivalent primary path. Keep the first spelling and order.
  for (const root of config.writableRoots) {
    const key = canonicalKey(expandPath(root, run.cwd));
    if (seen.has(key)) continue;
    seen.add(key);
    writableRoots.push(root);
  }
  for (const root of run.workspaceContext.roots) {
    const key = canonicalKey(root.path);
    if (seen.has(key)) continue;
    seen.add(key);
    writableRoots.push(canonicalPath(root.path));
  }
  return {
    ...config,
    writableRoots,
    workspaceRoots: run.workspaceContext.roots.map((root) => canonicalPath(root.path)),
  };
}

export class RunEnvironmentResolver {
  private readonly sandboxCache = new Map<string, Promise<SandboxBackend>>();
  private readonly resolveBackend: (config: SandboxConfig, cwd: string) => Promise<SandboxBackend>;

  constructor(private readonly deps: RunEnvironmentResolverDeps) {
    this.resolveBackend = deps.resolveBackend ?? resolveSandboxBackend;
  }

  resolveSandboxPolicy(run: RunEnvironmentInput) {
    const policy = this.resolveSandboxPolicyForCwd(run.cwd, run.sandboxMode);
    return { ...policy, config: appendWorkspaceRoots(policy.config, run) };
  }

  allowsBackgroundReadiness(cwd: string): boolean {
    return this.resolveSandboxPolicyForCwd(cwd).config.network !== "deny";
  }

  private resolveSandboxPolicyForCwd(cwd: string, mode?: SandboxMode) {
    const config = this.deps.config();
    const readSandbox = (scope: "managed" | "user" | "project", path?: string) => {
      try {
        return (this.deps.settings().getForScope(scope, path) as { sandbox?: SettingsSandbox })
          .sandbox;
      } catch {
        return undefined;
      }
    };
    const globalSandbox = readSandbox("user");
    let projectSandbox: SettingsSandbox | undefined;
    if (!config.isSubAgent && isProjectTrusted(cwd, config.projectTrusted)) {
      projectSandbox = readSandbox("project", cwd);
    } else if (
      !config.isSubAgent && !config.sandbox &&
      (globalSandbox?.mode ?? (config.headless ? "auto" : "off")) === "off"
    ) {
      // Only turn confinement on. Preserve the user's root lists and any network denial.
      const limit = this.deps.settings().projectSandboxLimit?.(cwd);
      if (limit) projectSandbox = { ...globalSandbox, ...limit };
    }
    const managedOfflineShell =
      config.settingsScope !== "isolated" && readSandbox("managed")?.profile === "offline-shell";
    if (mode !== undefined && !["off", "auto", "seatbelt", "bwrap"].includes(mode))
      throw new Error("Invalid run sandboxMode");
    return resolveSandboxConfig(
      config.sandbox,
      projectSandbox,
      globalSandbox,
      config.headless === true,
      { mode, managedOfflineShell },
    );
  }

  resolveSandbox(run: RunEnvironmentInput): Promise<SandboxBackend> {
    return this.resolveConfiguredSandbox(run.cwd, this.resolveSandboxConfig(run));
  }

  resolveSandboxConfig(run: RunEnvironmentInput): SandboxConfig {
    return this.resolveSandboxPolicy(run).config;
  }

  resolveConfiguredSandbox(cwd: string, config: SandboxConfig): Promise<SandboxBackend> {
    const pending = this.resolveCachedSandbox(cwd, config);
    if (config.profile !== "offline-shell") return pending;
    return pending.then((backend) => {
      if (backend.name === "off")
        throw new SandboxUnavailableError("auto", process.platform, "The offline shell profile requires an available OS sandbox.");
      return backend;
    });
  }

  private resolveCachedSandbox(cwd: string, config: SandboxConfig): Promise<SandboxBackend> {
    if (this.deps.runtime) return this.deps.runtime.resolveSandbox(config, cwd);

    const key = sandboxCacheKey(config, cwd);
    let cached = this.sandboxCache.get(key);
    if (!cached) {
      cached = this.resolveBackend(config, cwd);
      cached.catch(() => {
        if (this.sandboxCache.get(key) === cached) this.sandboxCache.delete(key);
      });
      this.sandboxCache.set(key, cached);
    }
    return cached;
  }

  async resolve(run: RunEnvironmentInput): Promise<{
    sandbox: SandboxBackend;
    sandboxConfig: SandboxConfig;
    shellEnv?: Record<string, string>;
  }> {
    const { cwd } = run;
    const { config: sandboxConfig } = this.resolveSandboxPolicy(run);
    const backend = await this.resolveConfiguredSandbox(cwd, sandboxConfig);
    return {
      sandbox: backend.name === "off" ? backend : { ...backend, network: sandboxConfig.network },
      sandboxConfig,
      shellEnv: this.readShellEnv(cwd),
    };
  }

  readShellEnv(cwd?: string): Record<string, string> | undefined {
    if (!cwd) return undefined;
    const config = this.deps.config();
    const merged: Record<string, string> = {};
    const layer = (env: Record<string, string> | undefined) => {
      for (const [key, value] of Object.entries(env ?? {})) {
        if (typeof value === "string") merged[key] = value;
      }
    };
    try {
      const settings = this.deps.settings().get() as {
        env?: Record<string, string>;
        localEnvironment?: { env?: Record<string, string> };
      };
      layer(settings.localEnvironment?.env);
      const scope = (config.settingsScope ?? "project") === "full" ? "full" : "project";
      // An untrusted project's credentials file sets no environment, like its settings.
      const credentialRoot = isProjectTrusted(cwd, config.projectTrusted) ? cwd : undefined;
      layer(this.deps.credentialAccess.envExposures(credentialRoot, scope));
      layer(settings.env);
    } catch {
      return undefined;
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }
}
