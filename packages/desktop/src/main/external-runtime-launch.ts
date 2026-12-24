import {
  builtinExternalRuntimes,
  runtimeModelDiscovery,
  runtimeStartsProcessPerTurn,
  runtimeUsesLoginPathRefresh,
  type ExternalRuntimeAdmission,
  type ExternalRuntimeDescriptor,
  RUNTIME_PROTOCOL_KIND,
  startExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { localExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import type { ExternalRuntimeStartRequest } from "./external-runtime-lifecycle.js";
import type { ExternalRuntimeServiceDeps } from "./external-runtime-service-deps.js";
import { stat } from "node:fs/promises";
import { findOnPath } from "./external-runtime-availability.js";
import { dlog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

const REFRESH_TIMEOUT_MS = 5_000;
const REFRESH_COOLDOWN_MS = 30_000;

export interface RuntimeLaunch {
  command: string;
  env: NodeJS.ProcessEnv;
}

/** A reusable logical session may still need new launch authority for its next process. */
export function needsRuntimeLaunchRenewal(admission?: ExternalRuntimeAdmission): boolean {
  if (!admission || !runtimeStartsProcessPerTurn(admission.descriptor)) return false;
  try {
    admission.assertLaunchCurrent?.();
    return false;
  } catch {
    return true;
  }
}

interface RuntimeLaunchResolverOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * Update `env` in place once when the executable is missing, e.g. a GUI Host
   * re-reading the login shell. Omitted: the current environment is final.
   */
  refreshEnvironment?: (context: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    log: (event: string, data?: Record<string, unknown>) => void;
  }) => Promise<unknown>;
  now?: () => number;
  log?: (event: string, data: Record<string, unknown>) => void;
}

/**
 * Resolve before reserving a session or opening its tool bridge. Discovery and
 * launch use the same executable check; launch pins its absolute command and
 * environment together. A failed GUI shell probe gets one bounded retry here,
 * never a replay of a provider request or an agent turn.
 */
export function createRuntimeLaunchResolver(options: RuntimeLaunchResolverOptions = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((event, data) => dlog("external-runtime", event, data));
  const refreshEnvironment = options.refreshEnvironment;
  const refresh =
    refreshEnvironment &&
    (() =>
      refreshEnvironment({
        env,
        timeoutMs: REFRESH_TIMEOUT_MS,
        log: (event, data) => log(event, data ?? {}),
      }));
  let pendingRefresh: Promise<void> | undefined;
  let retryAfter = 0;

  return async (cwd: string, descriptor: ExternalRuntimeDescriptor): Promise<RuntimeLaunch> => {
    const { id, displayName, launch } = descriptor;
    // ENOENT from spawn conflates a missing program with a missing cwd. Keep
    // these separate while the host still knows what it is preparing.
    try {
      if (!(await stat(cwd)).isDirectory()) {
        throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      log("launch.cwd_unavailable", { runtime: id, code });
      throw new Error(
        `${displayName} cannot start: working directory is unavailable (${code}): ` +
          `${JSON.stringify(cwd.slice(0, 300))}. Reopen an existing project folder and retry.`,
        { cause: error },
      );
    }

    let command = findOnPath(launch.command, env.PATH);
    let source = "current-path";
    if (!command) {
      // Concurrent windows share the same refresh. A repeatedly missing CLI
      // cannot spawn a login shell on every click; every call still reprobes
      // PATH, so a newly installed executable is immediately usable.
      if (refresh && !pendingRefresh && now() >= retryAfter) {
        pendingRefresh = Promise.resolve().then(async () => {
          const startedAt = now();
          log("launch.environment_refresh", { runtime: id });
          try {
            await refresh();
          } catch (error) {
            log("launch.environment_refresh_failed", {
              runtime: id,
              error: error instanceof Error ? error.name : "unknown",
            });
          } finally {
            retryAfter = now() + REFRESH_COOLDOWN_MS;
            pendingRefresh = undefined;
            log("launch.environment_refresh_finished", {
              runtime: id,
              elapsedMs: Math.max(0, now() - startedAt),
            });
          }
        });
      }
      if (pendingRefresh) await pendingRefresh;
      command = findOnPath(launch.command, env.PATH);
      source = "refreshed-path";
    }

    if (!command) {
      log("launch.executable_missing", { runtime: id, phase: "preflight" });
      throw new Error(
        `${displayName} CLI was not found in CodeShell's executable search path after checking the ` +
          `shell environment. Check that \`${launch.command} --version\` works in your terminal, then ` +
          "retry. No agent turn was started.",
      );
    }

    log("launch.executable_resolved", { runtime: id, source });
    return { command, env: { ...env } };
  };
}

export async function prepareExternalRuntimeProvider(
  request: ExternalRuntimeStartRequest,
  prepare: ReturnType<typeof createRuntimeLaunchResolver>,
  admitRuntime: ExternalRuntimeServiceDeps["admitRuntime"],
  projectTrusted: boolean,
  localStart: boolean,
  directory?: ExternalRuntimeServiceDeps["runtimeDirectory"],
) {
  const id = request.runtimeId ?? request.kind;
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(id))
    throw new Error("Invalid external runtime identity");
  const builtin = builtinExternalRuntimes.get(id);
  if (builtin) {
    if (RUNTIME_PROTOCOL_KIND[builtin.protocol] !== request.kind)
      throw new Error("External runtime identity changed");
    const providerLaunch = runtimeUsesLoginPathRefresh(builtin)
      ? await prepare(request.cwd, builtin)
      : directory?.resolveBuiltin(id)?.command;
    if (directory && !providerLaunch)
      throw new Error(`${builtin.displayName} executable is not installed`);
    const modelSupportsVision = request.model
      ? directory?.models.modelSupportsVision(request.model, undefined, id)
      : undefined;
    return {
      descriptor: builtin,
      options: {
        ...(typeof providerLaunch === "string"
          ? { providerLaunch: { command: providerLaunch } }
          : { providerLaunch: providerLaunch ?? undefined }),
        modelSupportsVision,
      },
    };
  }
  if (!admitRuntime || !localStart || !projectTrusted)
    throw new Error("Locally described runtimes require an authorized local Host workspace");
  if (
    request.toolProfile ||
    request.hasGoal ||
    request.workspaceProfile ||
    (request.permissionMode !== undefined &&
      request.permissionMode !== "default" &&
      request.permissionMode !== "plan")
  )
    throw new Error(
      "The locally described runtime cannot honor this identity or permission policy",
    );
  const admission = await admitRuntime(id, request.cwd, (descriptor) =>
    assertLocalRuntimeSelection(request, descriptor),
  );
  const { descriptor } = admission;
  const discovery = runtimeModelDiscovery(descriptor);
  if (request.model && discovery) {
    admission.assertCurrent();
    const models = await (admission.discoverModels?.(
      request.modelKey?.startsWith("external-runtime/"),
    ) ??
      discovery.discover({
        command: admission.command,
        args: admission.descriptor.launch.args,
        env: admission.environment,
        cwd: request.cwd,
        signal: admission.signal,
      }));
    admission.assertCurrent();
    const selected = models.find(({ model }) => model === request.model);
    if (!selected) throw new Error("The selected model is unavailable for this runtime");
    return { descriptor, options: { admission, modelSupportsVision: selected.supportsImages } };
  }
  return { descriptor, options: { admission } };
}

export function assertLocalRuntimeSelection(
  request: ExternalRuntimeStartRequest,
  descriptor: ExternalRuntimeDescriptor,
) {
  const { id, protocol } = descriptor;
  if (id !== request.runtimeId || RUNTIME_PROTOCOL_KIND[protocol] !== request.kind)
    throw new Error("External runtime protocol does not match the requested runtime");
  if (request.model !== undefined && !descriptor.options.includes("model"))
    throw new Error(`${descriptor.displayName} does not support model selection`);
  if (
    request.model &&
    descriptor.modelSource === "static" &&
    !descriptor.models.some((model) => model.id === request.model)
  )
    throw new Error("The selected model is unavailable for this runtime");
  const legacyModelKey = protocol === "acp" ? undefined : `${id}/${request.model ?? "default"}`;
  if (
    request.modelKey &&
    request.modelKey !== legacyModelKey &&
    request.modelKey !== localExternalRuntimeModelKey(protocol, id, request.model)
  )
    throw new Error("The selected model key belongs to a different runtime");
  if (request.planMode && !descriptor.options.includes("plan"))
    throw new Error(`${descriptor.displayName} does not support plan mode`);
  if (
    (request.developerInstructions || request.initialContext) &&
    !descriptor.options.includes("instructions")
  )
    throw new Error(`${descriptor.displayName} does not support instructions`);
}

export function connectExternalRuntimeProvider(
  start: typeof startExternalRuntimeSession,
  request: ExternalRuntimeStartRequest,
  options: Omit<
    Parameters<typeof startExternalRuntimeSession>[0],
    "kind" | "cwd" | "businessSessionId" | "model" | "initialContext"
  >,
) {
  return start({
    ...options,
    kind: request.kind,
    cwd: request.cwd,
    businessSessionId: request.sessionId,
    model: request.model,
    initialContext: request.initialContext,
  });
}
