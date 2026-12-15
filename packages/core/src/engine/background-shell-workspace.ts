import { saveShellDelivery } from "../session/shell-deliveries.js";
import type { RunEnvironmentResolver } from "./run-environment.js";
import type { EngineConfig } from "./types.js";
import type { SessionWorkspaceCapability } from "../capabilities/index.js";
import type { PrepareShellTask } from "../runtime/background-shell-delivery.js";
import { backgroundParkWorkspaceKey } from "../runtime/background-wait.js";
import type { SessionManager } from "../session/session-manager.js";
import type { ToolContext } from "../tool-system/context.js";
import { defaultSandboxTempRoots, type SandboxConfig } from "../tool-system/sandbox/index.js";
import {
  canonicalKey,
  legacySingleRootWorkspace,
  rebaseWorkspacePrimaryRoot,
} from "../workspace/workspace-context.js";

export function shellWorkspacePreparer(
  context: ToolContext,
  options: {
    capability?: SessionWorkspaceCapability;
    sessions: SessionManager;
    sandbox: SandboxConfig;
    environment: RunEnvironmentResolver;
    config: EngineConfig;
    mode(): string;
  },
): PrepareShellTask | undefined {
  const { cwd, workspace } = context;
  const create = options.capability?.createShellWorkspace;
  const mode = options.mode();
  if (
    !create ||
    !workspace ||
    context.planMode ||
    options.config.isSubAgent ||
    (options.config.projectTrusted !== true && !context.workspaceBridge)
  )
    return;
  const { sessions } = options;
  return async (attempt, signal) => {
    const { sessionId } = attempt;
    const bridge = context.workspaceBridge;
    const initial = sessions.readSessionState(sessionId);
    if (!initial || options.config.projectTrusted === false)
      throw new Error("Untrusted Shell workspace");
    const current = () => {
      const state = sessions.readSessionState(sessionId);
      return (
        state?.sessionId === sessionId &&
        sessionId === context.sessionId &&
        state.startedAt === initial.startedAt &&
        state.cwd === initial.cwd &&
        state.project?.projectId === initial.project?.projectId &&
        state.project?.mainRootId === initial.project?.mainRootId &&
        canonicalKey(state.workspace?.root ?? state.cwd) === canonicalKey(cwd) &&
        (!state.project ||
          (state.project.projectId === workspace.projectId &&
            state.project.mainRootId === workspace.sessionMainRootId)) &&
        options.config.projectTrusted !== false &&
        options.mode() === mode &&
        context.isSourceProfileCurrent?.() !== false
      );
    };
    const authorize = async (check: AbortSignal) => {
      check.throwIfAborted();
      if (!current()) throw new Error("Shell workspace authority changed");
      if (bridge) {
        // A bridge may outlive a cancelled run. Never wait for its full
        // approval timeout to release a stopped task.
        const live = await new Promise<
          Awaited<ReturnType<NonNullable<typeof bridge.resolve>>> | undefined
        >((resolve, reject) => {
          const stop = () => reject(check.reason);
          check.addEventListener("abort", stop, { once: true });
          Promise.resolve(bridge.resolve?.())
            .then(resolve, reject)
            .finally(() => check.removeEventListener("abort", stop));
        });
        if (
          !live?.projectTrusted ||
          canonicalKey(live.cwd) !== canonicalKey(initial.cwd) ||
          backgroundParkWorkspaceKey(
            rebaseWorkspacePrimaryRoot(
              live.workspaceContext ?? legacySingleRootWorkspace(live.cwd),
              cwd,
            ),
          ) !== backgroundParkWorkspaceKey(workspace)
        )
          throw new Error("Shell workspace is unavailable or no longer trusted");
      }
      if (!current()) throw new Error("Shell Session changed");
    };
    signal.throwIfAborted();
    await authorize(signal);
    const task = await create(cwd, attempt, signal);
    try {
      const sandbox = await options.environment.resolveConfiguredSandbox(task.root, {
        ...options.sandbox,
        writableRoots: [task.root, ...task.writableRoots, ...defaultSandboxTempRoots()],
      });
      if (context.sandbox?.name !== "off" && sandbox.name === "off")
        throw new Error("Task sandbox unavailable");
      await task.verifyStart(signal, () => authorize(signal));
      signal.throwIfAborted();
      return {
        cwd: task.root,
        sandbox,
        publish: (delivery) =>
          saveShellDelivery(attempt, sessions.getStorageDir(), initial.startedAt, delivery),
        current,
        release: task.release,
        async capture(endSignal) {
          await authorize(endSignal);
          return task.capture(endSignal, () => authorize(endSignal));
        },
      };
    } catch (error) {
      await task.release();
      throw error;
    }
  };
}
