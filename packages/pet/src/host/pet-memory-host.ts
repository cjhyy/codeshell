import { resolveLLMConfigForTag } from "@cjhyy/code-shell-core/extension";
import { promptCacheSnapshotPolicy } from "@cjhyy/code-shell-core/extension/host";
import type { MobileRemoteGatewayStatus } from "./host-contracts.js";
import type { PetHostActionContext } from "./pet-dispatch-contracts.js";
import type { PetWorldContextInput } from "./pet-dispatch-helpers.js";
import type { PetMemoryStore } from "./pet-memory-store.js";

export function createPetMemoryHost(store: PetMemoryStore) {
  return async (
    payload: Record<string, unknown>,
    context?: Pick<PetHostActionContext, "originRef" | "groundedTasks">,
  ): Promise<Record<string, unknown>> => {
    const action = payload.action;
    const text = typeof payload.text === "string" ? payload.text : "";
    const memoryId = typeof payload.memoryId === "string" ? payload.memoryId : "";
    if (action === "remember") {
      const before = new Map(store.list().map((entry) => [entry.id, entry] as const));
      const entry = await store.remember(text, "mimi", {
        originRef: context?.originRef,
        taskIds: context?.groundedTasks?.map((task) => task.taskId),
      });
      const previous = before.get(entry.id);
      const unchanged =
        previous !== undefined &&
        previous.text === entry.text &&
        previous.source === entry.source &&
        previous.updatedAt === entry.updatedAt;
      return { action, id: entry.id, ...(unchanged ? { unchanged: true } : {}) };
    }
    if (action === "update") {
      const entry = await store.update(memoryId, text);
      return { action, id: entry.id };
    }
    if (action === "forget") {
      const entry = await store.forget(memoryId);
      return { action, id: entry.id };
    }
    throw new Error("invalid memory action");
  };
}

/** Only the route fingerprint and reuse window cross the storage boundary. */
function snapshotPolicy(input: PetWorldContextInput, settings?: Record<string, unknown> | null) {
  if (input.memoryMode !== "index" || !input.memoryIndexScope || !settings) return;
  try {
    const model = input.memoryIndexModel;
    const config = resolveLLMConfigForTag(
      settings as Parameters<typeof resolveLLMConfigForTag>[0],
      "text",
      model,
    );
    // A missing pinned connection must never inherit another route's window.
    if (!config || (model && config.modelKey !== model)) return;
    return promptCacheSnapshotPolicy(config);
  } catch {
    // An unavailable route hint must not prevent a live memory lookup.
    return;
  }
}

export function memoryRecallInput(
  input: PetWorldContextInput,
  settings?: Record<string, unknown> | null,
) {
  const policy = snapshotPolicy(input, settings);
  return {
    message: input.message,
    memoryMode: input.memoryMode,
    memoryIndexScope: policy
      ? JSON.stringify([input.memoryIndexScope, policy.route, policy.idleMs])
      : input.memoryIndexScope,
    memoryIndexIdleMs: policy?.idleMs,
    originRef: input.originRef,
    groundedObjectives: input.groundedTasks.map((task) => task.objective),
    taskIds: input.groundedTasks.map((task) => task.taskId),
  };
}

/** Every manager turn recalls from the same durable store the Host action edits. */
export function createPetMemoryWorldContext(
  store: PetMemoryStore,
  remoteStatus: () => MobileRemoteGatewayStatus,
  readSettings?: () => Record<string, unknown> | null,
) {
  return async (input: PetWorldContextInput): Promise<Record<string, unknown>> => {
    await store.load();
    const remote = remoteStatus();
    const recalled = store.recall(memoryRecallInput(input, readSettings?.()));
    return {
      ...recalled,
      mobileRemote: petRemoteMemoryContext(remote),
    };
  };
}

export function petRemoteMemoryContext(remote: MobileRemoteGatewayStatus) {
  return {
    running: remote.running,
    tunnelConnected: remote.tunnelConnected,
    passcodeSet: remote.passcodeSet,
    ...(remote.url ? { url: remote.url } : {}),
  };
}
