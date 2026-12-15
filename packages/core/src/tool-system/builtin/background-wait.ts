import { setTimeout as delay } from "node:timers/promises";
import { backgroundShellManager } from "../../runtime/background-shell.js";
import { observeBackgroundWorkChange } from "../../runtime/background-work-lifecycle.js";
import { supportsOwnedServiceReadiness } from "../../runtime/owned-service-readiness.js";
import {
  backgroundWaitRef,
  backgroundParkWorkspaceKey,
  MAX_BACKGROUND_PARK_MS,
  MAX_READINESS_TARGETS,
  readBackgroundWaitRef,
  resolveBackgroundWait,
  waitForBackgroundWork,
  type BackgroundWaitKind,
  type BackgroundWaitSnapshot,
} from "../../runtime/background-wait.js";
import type { ToolDefinition } from "../../types.js";
import type { ToolContext } from "../context.js";
import { asyncAgentRegistry } from "./agent-registry.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { notificationQueue } from "./agent-notifications.js";

const MAX_TARGETS = 16;
const MAX_TIMEOUT_MS = 10_000;
const MAX_REFERENCE_LENGTH = 750;

export const waitBackgroundToolDef: ToolDefinition = {
  name: "WaitBackground",
  description:
    "List this session's background references and supported wait conditions, or wait up " +
    "to 10 seconds for all or any of the specified references to reach a terminal state. Pass the " +
    "exact work_ref from a launch receipt or action=list. A satisfied wait can include failures " +
    "or cancellations. Timing out or stopping the wait does not stop the work. On a supported " +
    "interactive host, park can wait up to one hour for work launched with observe_only. " +
    "Use until=ready and the Bash readiness_ref to wait for an owned loopback service.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "wait"], description: "Default: wait." },
      targets: {
        type: "array",
        minItems: 1,
        maxItems: MAX_TARGETS,
        items: {
          type: "object",
          properties: {
            work_ref: { type: "string", maxLength: MAX_REFERENCE_LENGTH },
            until: { type: "string", enum: ["terminal", "ready"] },
            readiness_ref: { type: "string", maxLength: 41 },
          },
          required: ["work_ref", "until"],
          additionalProperties: false,
        },
      },
      match: { type: "string", enum: ["all", "any"] },
      mode: { type: "string", enum: ["bounded", "park"] },
      timeout_ms: {
        type: "integer",
        minimum: 1,
        maximum: MAX_BACKGROUND_PARK_MS,
        description: "Up to 10 seconds for bounded mode or one hour for park.",
      },
    },
    additionalProperties: false,
  },
};

type ManagedEntry = NonNullable<
  ReturnType<typeof asyncAgentRegistry.get> | ReturnType<typeof backgroundJobRegistry.get>
>;

function ownedSnapshot(
  kind: "subagent" | "job",
  id: string,
  entry: ManagedEntry | undefined,
  sessionId: string,
): BackgroundWaitSnapshot | undefined {
  if (!entry || entry.sessionId !== sessionId) return;
  return {
    work_ref: backgroundWaitRef(kind, id, entry),
    status: entry.status === "cancelling" ? "running" : entry.status,
  };
}

function currentTarget(
  kind: BackgroundWaitKind,
  id: string,
  sessionId: string,
  shells: typeof backgroundShellManager,
): BackgroundWaitSnapshot | undefined {
  if (kind === "shell") return shells.waitSnapshot(id, sessionId);
  const entry = kind === "subagent" ? asyncAgentRegistry.get(id) : backgroundJobRegistry.get(id);
  return ownedSnapshot(kind, id, entry, sessionId);
}

function isObservedOwner(
  { kind, id }: NonNullable<ReturnType<typeof readBackgroundWaitRef>>,
  ref: string,
  sessionId: string,
  shells: typeof backgroundShellManager,
): boolean {
  if (kind === "shell") return shells.isObservedWait(id, sessionId, ref);
  const entry = kind === "subagent" ? asyncAgentRegistry.get(id) : backgroundJobRegistry.get(id);
  return (
    entry?.sessionId === sessionId &&
    entry.observeOnly === true &&
    backgroundWaitRef(kind, id, entry) === ref
  );
}

/** The host can establish liveness from its own registry. Terminal proof comes
 * from the persisted receipt, even if the owner is still in memory. */
export function readLiveObservedBackgroundWait(
  sessionId: string,
  ref: string,
): BackgroundWaitSnapshot | undefined {
  const target = readBackgroundWaitRef(ref);
  if (!target || !isObservedOwner(target, ref, sessionId, backgroundShellManager)) return;
  const current = currentTarget(target.kind, target.id, sessionId, backgroundShellManager);
  return current?.status === "running" ? current : undefined;
}

function listTargets(
  sessionId: string,
  shells: typeof backgroundShellManager,
  allowReadiness: boolean,
) {
  const candidates: { kind: BackgroundWaitKind; work_id: string; startedAt: number }[] = [
    ...shells.listForSession(sessionId).map(({ shellId, startedAt }) => ({
      kind: "shell" as const,
      work_id: shellId,
      startedAt,
    })),
    ...asyncAgentRegistry.listForSession(sessionId).map(({ agentId, startedAt }) => ({
      kind: "subagent" as const,
      work_id: agentId,
      startedAt,
    })),
    ...backgroundJobRegistry.listForSession(sessionId).map(({ jobId, startedAt }) => ({
      kind: "job" as const,
      work_id: jobId,
      startedAt,
    })),
  ];
  return candidates
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 64)
    .flatMap(({ kind, work_id }) => {
      const current = currentTarget(kind, work_id, sessionId, shells);
      if (!current) return [];
      const readinessRef =
        allowReadiness && kind === "shell"
          ? shells.readinessRef(work_id, sessionId, current.work_ref)
          : undefined;
      return [{ kind, work_id, ...current, ...(readinessRef && { readiness_ref: readinessRef }) }];
    });
}

export async function waitBackgroundTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const sessionId = ctx?.sessionId;
  if (!sessionId) return JSON.stringify({ status: "unavailable" });
  const shells = ctx.backgroundShells ?? backgroundShellManager;
  const canCheckReadiness = () =>
    ctx.sandbox?.network !== "deny" && supportsOwnedServiceReadiness();
  if (args.action === "list") {
    const allowReadiness = canCheckReadiness();
    return JSON.stringify({
      status: "listed",
      capabilities: {
        conditions: allowReadiness ? ["terminal", "ready"] : ["terminal"],
        modes: ctx.armBackgroundPark ? ["bounded", "park"] : ["bounded"],
      },
      targets: listTargets(sessionId, shells, allowReadiness),
    });
  }
  const { targets, match, mode, timeout_ms: timeoutMs } = args;
  if (mode === "park" && !ctx.armBackgroundPark)
    return JSON.stringify({ status: "unsupported", mode });
  if (
    (args.action !== undefined && args.action !== "wait") ||
    (mode !== "bounded" && mode !== "park") ||
    (match !== "all" && match !== "any") ||
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > (mode === "park" ? MAX_BACKGROUND_PARK_MS : MAX_TIMEOUT_MS) ||
    !Array.isArray(targets) ||
    targets.length === 0 ||
    targets.length > MAX_TARGETS
  )
    return JSON.stringify({ status: "invalid_request" });

  const references = new Map<string, NonNullable<ReturnType<typeof readBackgroundWaitRef>>>();
  const readiness = new Map<string, string>();
  for (const target of targets) {
    if (
      target?.until === "ready" &&
      (typeof target.readiness_ref !== "string" || !canCheckReadiness())
    ) {
      return JSON.stringify({ status: "unsupported", until: "ready" });
    }
    if (
      (target?.until !== "terminal" && target?.until !== "ready") ||
      typeof target.work_ref !== "string" ||
      target.work_ref.length > MAX_REFERENCE_LENGTH ||
      references.has(target.work_ref)
    )
      return JSON.stringify({ status: "invalid_request" });
    const reference = readBackgroundWaitRef(target.work_ref);
    if (!reference) return JSON.stringify({ status: "unavailable" });
    if (target.until === "ready") {
      if (reference.kind !== "shell")
        return JSON.stringify({ status: "unsupported", until: "ready" });
      if (shells.readinessRef(reference.id, sessionId, target.work_ref) !== target.readiness_ref) {
        return JSON.stringify({ status: "unavailable" });
      }
      readiness.set(target.work_ref, target.readiness_ref);
      if (readiness.size > MAX_READINESS_TARGETS)
        return JSON.stringify({ status: "invalid_request" });
    }
    references.set(target.work_ref, reference);
  }
  const readTarget = (
    ref: string,
    target: NonNullable<ReturnType<typeof readBackgroundWaitRef>>,
  ) => {
    const readinessRef = readiness.get(ref);
    if (readinessRef) return shells.readinessBoundary(target.id, sessionId, ref, readinessRef);
    const current = currentTarget(target.kind, target.id, sessionId, shells);
    const receipt = notificationQueue.observedResult(sessionId, ref)?.payload;
    if (receipt) {
      return {
        work_ref: ref,
        status: receipt.status,
        ...(receipt.shellDelivery ? { shell_delivery: receipt.shellDelivery } : {}),
        ...(receipt.exitCode !== undefined ? { exit_code: receipt.exitCode } : {}),
        ...(receipt.signal ? { signal: receipt.signal } : {}),
      };
    }
    if (current?.work_ref === ref) {
      if (
        current.status !== "running" &&
        (target.kind !== "shell" || mode === "park") &&
        isObservedOwner(target, ref, sessionId, shells)
      ) {
        return { work_ref: ref, status: "unavailable" as const };
      }
      return current;
    }
  };
  const snapshot = () =>
    Array.from(
      references,
      ([ref, target]): BackgroundWaitSnapshot =>
        readTarget(ref, target) ?? { work_ref: ref, status: "unavailable" },
    );
  // Reject an unknown or foreign reference even when match=any could succeed.
  if (Array.from(references).some(([ref, target]) => !readTarget(ref, target)))
    return JSON.stringify({ status: "unavailable" });

  if (readiness.size > 0 && mode === "bounded") {
    const result = await waitForOwnedReadiness(
      (signal) =>
        Promise.all(
          Array.from(references, async ([ref, target]) => {
            const readinessRef = readiness.get(ref);
            return readinessRef
              ? shells.checkReadiness(target.id, sessionId, ref, readinessRef, signal)
              : (readTarget(ref, target) ?? { work_ref: ref, status: "unavailable" as const });
          }),
        ),
      match,
      timeoutMs,
      ctx.signal,
    );
    return JSON.stringify(result);
  }

  if (mode === "park") {
    const permissionMode = ctx.permissionMode ?? "default";
    const origin = ctx.originClientMessageId ?? ctx.backgroundParkOrigin;
    if (
      !origin ||
      !ctx.cwd ||
      (permissionMode !== "default" && permissionMode !== "dontAsk" && permissionMode !== "plan") ||
      ctx.signal?.aborted ||
      Array.from(references).some(
        ([ref, target]) =>
          !isObservedOwner(target, ref, sessionId, shells) &&
          !notificationQueue.observedResult(sessionId, ref),
      )
    )
      return JSON.stringify({ status: "unsupported", mode });
    const outcome = resolveBackgroundWait(snapshot(), match);
    if (outcome) return JSON.stringify(outcome);
    const waitId = ctx.armBackgroundPark?.({
      origin,
      cwd: ctx.cwd,
      workspaceKey: backgroundParkWorkspaceKey(ctx.workspace),
      permissionMode,
      refs: Array.from(references.keys()),
      ...(readiness.size > 0 && { readiness: Object.fromEntries(readiness) }),
      match,
      timeoutMs,
    });
    return JSON.stringify(
      waitId ? { status: "parked", wait_id: waitId } : { status: "unavailable" },
    );
  }

  const result = await waitForBackgroundWork({
    snapshot,
    match,
    timeoutMs,
    signal: ctx.signal,
    observe(listener) {
      const dispose = [
        observeBackgroundWorkChange((change) => {
          if (change.sessionId === sessionId) listener();
        }),
        asyncAgentRegistry.subscribe(listener),
        backgroundJobRegistry.subscribe(listener),
      ];
      return () => dispose.forEach((unsubscribe) => unsubscribe());
    },
  });
  return JSON.stringify(result);
}

async function waitForOwnedReadiness(
  snapshot: (signal: AbortSignal) => Promise<BackgroundWaitSnapshot[]>,
  match: "all" | "any",
  timeoutMs: number,
  caller?: AbortSignal,
) {
  const deadline = performance.now() + timeoutMs;
  const limit = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, limit]) : limit;
  for (;;) {
    const observed = await snapshot(signal);
    const remaining = deadline - performance.now();
    const expired = remaining <= 0 || limit.aborted;
    const targets = expired
      ? observed.map((target) =>
          target.status === "ready" ? { ...target, status: "running" as const } : target,
        )
      : observed;
    const outcome = resolveBackgroundWait(targets, match, expired, caller?.aborted);
    if (outcome) return outcome;
    await delay(Math.min(150, Math.max(1, remaining)), undefined, { signal }).catch(() => {});
  }
}
