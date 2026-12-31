import { createHash } from "node:crypto";
import {
  isPetHostActionRequest,
  isPetWorkExecutionBackend,
  isPetExecutionTarget,
  samePetTarget,
  MAX_MIMI_LEDGER_CONTEXT_LENGTH,
  MIMI_LEDGER_LISTS,
  type PetContextOriginRef,
  type PetGroundedTaskRef,
  type PetGatewayReplyCapability,
  type PetWorkDelegation,
} from "../index.js";
import { MAX_RUNTIME_CONTEXT_LENGTH, serializePetWorldJson } from "../index.protocol.js";
import { sessionSelectorId } from "../index.disclosure.js";
import {
  originalSubmission,
  petDelegationSessionId,
  petDelegationTaskId,
} from "./pet-work-delegation-host.js";
import type { PetContextEventKind } from "./pet-context-links.js";
import type {
  PetAutoDelegation,
  PetDispatchOptions,
  PetHostActionExecution,
} from "./pet-dispatch-contracts.js";

/**
 * Pure helpers shared by the dispatch service and the manager turns moved
 * out of it (closure, report): the bounded runtime context, workspace and
 * reusable-Session ids, and readers for a manager run's Pet results.
 */

export interface PetWorldContextInput {
  message: string;
  memoryMode?: "index" | "omit";
  /** Host-local snapshot identity. Never included in the runtime world. */
  memoryIndexScope?: string;
  /** Manager route pinned by the Host, including per-turn overrides. */
  memoryIndexModel?: string;
  clientMessageId: string;
  eventKind: PetContextEventKind;
  originRef: PetContextOriginRef;
  /** Related host-ledger references, not current instructions or continuation authority. */
  groundedTasks: PetGroundedTaskRef[];
  associationState: "available" | "unavailable" | "disabled";
}

export function contextAssociationFor(input: PetWorldContextInput): Record<string, unknown> {
  return {
    originRef: input.originRef,
    eventKind: input.eventKind,
    clientMessageId: input.clientMessageId,
    groundedTasks: input.groundedTasks,
    associationState: input.associationState,
  };
}

export const NO_WORKSPACE_ID = "no-workspace";
const OMIT_JSON_VALUE = Symbol("omit-json-value");

/**
 * Keep the final serialized runtime context inside the Pet protocol limit.
 * Values are retained in insertion order; arrays therefore keep only a valid
 * prefix (the memory store is newest-first), while oversized strings/objects
 * are recursively shortened instead of rejecting the whole manager turn.
 */
export function stringifyBoundedPetWorld(
  world: Readonly<Record<string, unknown>>,
  maximum = MAX_RUNTIME_CONTEXT_LENGTH,
): string {
  // Fast path: JSON.stringify already omits undefined-valued keys, so an
  // in-budget world serializes to exactly what the per-key trimming below
  // would produce — without the O(keys) full-size checks.
  try {
    const serialized = serializePetWorldJson(world);
    if (serialized !== undefined && serialized.length <= maximum) {
      return serialized;
    }
  } catch {
    // Unserializable values fall through to the per-key trimming below.
  }
  const bounded: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(world)) {
    if (value === undefined) continue;
    const fitted = fitJsonValue(value, (candidate) =>
      jsonFits({ ...bounded, [key]: candidate }, maximum),
    );
    if (fitted !== OMIT_JSON_VALUE) bounded[key] = fitted;
  }
  return serializePetWorldJson(bounded) ?? "{}";
}

/** A bounded JSON object to pass as Host profile parameters. */
export function boundPetWorld(
  world: Readonly<Record<string, unknown>>,
  maximum = MAX_RUNTIME_CONTEXT_LENGTH,
): Readonly<Record<string, unknown>> {
  return JSON.parse(stringifyBoundedPetWorld(world, maximum)) as Record<string, unknown>;
}

function fitJsonValue(
  value: unknown,
  fits: (candidate: unknown) => boolean,
): unknown | typeof OMIT_JSON_VALUE {
  if (fits(value)) return value;
  if (typeof value === "string") {
    let low = 0;
    let high = value.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(value.slice(0, middle))) low = middle;
      else high = middle - 1;
    }
    return fits(value.slice(0, low)) ? value.slice(0, low) : OMIT_JSON_VALUE;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const entry of value) {
      if (!fits([...result, entry])) break;
      result.push(entry);
    }
    return fits(result) ? result : OMIT_JSON_VALUE;
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = Object.create(null);
    let entries: [string, unknown][];
    try {
      entries = Object.entries(value);
    } catch {
      return OMIT_JSON_VALUE;
    }
    for (const [key, entry] of entries) {
      if (entry === undefined) continue;
      const fitted = fitJsonValue(entry, (candidate) => fits({ ...result, [key]: candidate }));
      if (fitted !== OMIT_JSON_VALUE) result[key] = fitted;
    }
    return fits(result) ? result : OMIT_JSON_VALUE;
  }
  return OMIT_JSON_VALUE;
}

function jsonFits(value: unknown, maximum: number): boolean {
  try {
    const serialized = serializePetWorldJson(value);
    return serialized !== undefined && serialized.length <= maximum;
  } catch {
    return false;
  }
}

/**
 * Trailing separators must not split one workspace into two ids: the tracked
 * project list and a disk session's cwd can disagree only by a trailing slash
 * (e.g. "/work/site/" vs "/work/site"). Mirrors the normalization the former
 * renderer PetAutoDelegationHost applied before this moved into the host.
 */
export function normalizeWorkspacePath(path: string): string {
  return path.replace(/[/\\]+$/, "");
}

export function workspaceIdForPath(path: string): string {
  return `workspace-${createHash("sha256").update(path).digest("hex").slice(0, 16)}`;
}

/**
 * Reusable-Session selectors are the shared disclosure convention, so the ids
 * Mimi reads from the Sessions tool and the ids this host injects/validates
 * can never drift apart.
 */
export const reusableSessionId = sessionSelectorId;

export function delegationLaunchIds(
  requestId: string,
  index: number,
  count: number,
): { clientMessageId: string; requestClientMessageId?: string } {
  if (count === 1) return { clientMessageId: requestId };
  return { clientMessageId: `${requestId}:${index}:work`, requestClientMessageId: requestId };
}

export function isPetRunReplay(result: unknown): boolean {
  return (
    !!result && typeof result === "object" && (result as { replayed?: unknown }).replayed === true
  );
}

/** Resolve a historical launch by the same ids used when it was originally admitted. */
export async function readPetDelegationLaunch(
  longTasks: PetDispatchOptions["longTasks"],
  request: Pick<
    PetAutoDelegation,
    | "clientMessageId"
    | "requestClientMessageId"
    | "targetSessionId"
    | "executionTarget"
    | "executionBackend"
  > & { selector?: string } & ({ workspaceId: string } | { workspacePath: string | null }),
): Promise<
  { taskId: string; sessionId: string; cwd: string; reusedSession: boolean } & ReturnType<
    typeof originalSubmission
  >
> {
  const id = petDelegationTaskId(request.clientMessageId);
  const task = await longTasks?.get?.(id);
  if (
    task?.id === id &&
    task.originClientMessageId === request.clientMessageId &&
    task.requestClientMessageId === request.requestClientMessageId &&
    samePetTarget(task.executionTarget, request.executionTarget) &&
    task.executionBackend === request.executionBackend &&
    task.executionBackend !== "codex" &&
    (!task.executionTarget || !!task.executionBinding) &&
    (!request.selector || request.selector === reusableSessionId(task.sessionId)) &&
    !task.submissionPending &&
    (!request.targetSessionId || task.sessionId === request.targetSessionId) &&
    ("workspaceId" in request
      ? request.workspaceId ===
        (task.workspacePath ? workspaceIdForPath(task.workspacePath) : NO_WORKSPACE_ID)
      : task.workspacePath === request.workspacePath)
  ) {
    if (task.startedAt || task.runId) {
      return {
        taskId: task.id,
        sessionId: task.sessionId,
        cwd: task.workspacePath ?? "",
        ...originalSubmission(task),
        reusedSession: task.sessionId !== petDelegationSessionId(task.originClientMessageId),
      };
    }
    if (task.status === "failed") {
      throw new Error(task.lastError ?? "The original delegation was not accepted");
    }
  }
  throw new Error("This delegation is awaiting its original launch receipt.");
}

export function parsePetWorkDelegation(value: unknown): PetWorkDelegation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.workspaceId !== "string" ||
    !record.workspaceId.trim() ||
    typeof record.objective !== "string" ||
    !record.objective.trim() ||
    (record.estimatedMinutes !== undefined && typeof record.estimatedMinutes !== "number")
  ) {
    return null;
  }
  if (
    record.reusableSessionId !== undefined &&
    (typeof record.reusableSessionId !== "string" || !record.reusableSessionId.trim())
  ) {
    return null;
  }
  if (
    Object.keys(record).some(
      (key) =>
        ![
          "workspaceId",
          "objective",
          "estimatedMinutes",
          "executionTarget",
          "executionBackend",
          "reusableSessionId",
          "continuationEvidence",
        ].includes(key),
    ) ||
    (record.executionTarget !== undefined &&
      (!isPetExecutionTarget(record.executionTarget) ||
        record.executionBackend !== undefined ||
        record.workspaceId !== record.workspaceId.trim()))
  )
    return null;
  if (
    record.executionBackend !== undefined &&
    !isPetWorkExecutionBackend(record.executionBackend)
  ) {
    return null;
  }
  return {
    workspaceId: record.workspaceId.trim(),
    objective: record.objective.trim(),
    ...(typeof record.estimatedMinutes === "number"
      ? { estimatedMinutes: record.estimatedMinutes }
      : {}),
    ...(record.executionTarget && { executionTarget: record.executionTarget }),
    ...(record.executionBackend === "codex" ? { executionBackend: "codex" as const } : {}),
    ...(typeof record.reusableSessionId === "string"
      ? { reusableSessionId: record.reusableSessionId.trim() }
      : {}),
    // Retain even malformed evidence for the shared fail-closed reuse gate.
    // An old/invalid proof requests new work; it must never authorize reuse.
    ...(record.continuationEvidence !== undefined
      ? {
          continuationEvidence:
            record.continuationEvidence as PetWorkDelegation["continuationEvidence"],
        }
      : {}),
  };
}

export function readPetWorkDelegations(result: unknown): PetWorkDelegation[] {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  // New shape: RunResult.extensions.pet.workDelegation (generic result slot);
  // legacy petWorkDelegation mirror kept as fallback for older workers.
  const extensions = (result as { extensions?: unknown }).extensions;
  const petExtension =
    extensions && typeof extensions === "object" && !Array.isArray(extensions)
      ? (extensions as { pet?: unknown }).pet
      : undefined;
  const petResults =
    petExtension && typeof petExtension === "object" && !Array.isArray(petExtension)
      ? (petExtension as { workDelegation?: unknown; workDelegations?: unknown })
      : undefined;
  const parse = (raw: unknown) => {
    const entry = parsePetWorkDelegation(raw);
    if (!entry && raw && typeof raw === "object" && "executionTarget" in raw)
      throw Error("Invalid Mimi execution target. No work was delegated.");
    return entry;
  };
  if (Array.isArray(petResults?.workDelegations)) {
    if (petResults.workDelegations.length > 8) return [];
    const parsed = petResults.workDelegations.map(parse);
    return parsed.every((entry): entry is PetWorkDelegation => entry !== null) ? parsed : [];
  }
  const delegation =
    petResults?.workDelegation ?? (result as { petWorkDelegation?: unknown }).petWorkDelegation;
  const parsed = parse(delegation);
  return parsed ? [parsed] : [];
}

export function readPetHostActionRequests(
  result: unknown,
  allowedKinds: ReadonlySet<string>,
): Array<{ kind: string; payload: Record<string, unknown> }> {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const extensions = (result as { extensions?: unknown }).extensions;
  const petExtension =
    extensions && typeof extensions === "object" && !Array.isArray(extensions)
      ? (extensions as { pet?: unknown }).pet
      : undefined;
  const reported =
    petExtension && typeof petExtension === "object" && !Array.isArray(petExtension)
      ? (petExtension as { hostActions?: unknown }).hostActions
      : undefined;
  if (!Array.isArray(reported) || reported.length > 8) return [];
  const requests: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const seenKinds = new Set<string>();
  for (const entry of reported) {
    if (!isPetHostActionRequest(entry)) return [];
    const { kind, payload } = entry;
    if (!allowedKinds.has(kind) || seenKinds.has(kind)) {
      return [];
    }
    seenKinds.add(kind);
    requests.push({ kind, payload: payload as Record<string, unknown> });
  }
  return requests;
}

/**
 * What a manager turn moved out of PetDispatchService needs from it: its
 * options and the shared turn plumbing (admission, world context, host
 * actions). The service passes itself; nothing here is new behaviour.
 */
export interface PetManagerTurnHost {
  readonly options: PetDispatchOptions;
  getReplyAttachmentRoots(): Promise<string[]>;
  currentVoiceContext(): Promise<string>;
  prepareWorldContextInput(
    input: Omit<PetWorldContextInput, "groundedTasks" | "associationState">,
    knownTasks?: PetGroundedTaskRef[],
  ): Promise<PetWorldContextInput>;
  recallWorld(input: PetWorldContextInput): Promise<Record<string, unknown>>;
  /** One background manager run on Mimi's Session, admitted like a chat turn. */
  requestManagerRun(
    params: Record<string, unknown>,
    producer: string,
  ): Promise<
    { ok: true; result: unknown } | { ok: false; message: string; code?: number; settled?: true }
  >;
  executeHostActions(
    requests: Array<{ kind: string; payload: Record<string, unknown> }>,
    gatewayReplyCapability?: PetGatewayReplyCapability,
    replayIdentity?: { petSessionId: string; clientMessageId?: string },
  ): Promise<PetHostActionExecution[]>;
}

/**
 * Split Mimi's world into the per-turn runtime context and the durable lists
 * the context ledger carries (see pet world-ledger). Each part is bounded.
 */
export function splitPetWorld(world: Readonly<Record<string, unknown>>): {
  runtimeContext: Readonly<Record<string, unknown>>;
  ledgerContext: Readonly<Record<string, unknown>>;
} {
  const lists = new Set<string>(MIMI_LEDGER_LISTS);
  const perTurn: Record<string, unknown> = Object.create(null);
  const durable: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(world)) {
    if (value === undefined) continue;
    (lists.has(key) ? durable : perTurn)[key] = value;
  }
  return {
    runtimeContext: boundPetWorld(perTurn),
    ledgerContext: boundPetWorld(durable, MAX_MIMI_LEDGER_CONTEXT_LENGTH),
  };
}

/** Internal turns carry the last lists, so the ledger never reads them as removed. */
export function withPetLedgerContext(
  params: Record<string, unknown>,
  last: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const profileParams = params.profileParams as Record<string, unknown> | undefined;
  if (params.behaviorMode !== "pet" || !last || !profileParams) return params;
  if (Object.prototype.hasOwnProperty.call(profileParams, "ledgerContext")) return params;
  return { ...params, profileParams: { ...profileParams, ledgerContext: last } };
}
