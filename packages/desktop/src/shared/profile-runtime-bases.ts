import { isBuiltinRuntimeId, parseExternalRuntimeModelKey } from "./external-runtime-models.js";
import { executionRuntimeId, type ProfileRuntimePreference } from "./session-execution-model.js";

/** One row of the model picker's directory snapshot (configured + external models). */
export interface RuntimeDirectoryEntry {
  key: string;
  label: string;
  provider: string;
  providerLabel?: string;
  workspaceVersionExpiresAt?: number;
}

export interface RuntimeBaseModel {
  key: string;
  /** Model id as stored in a profile preference. */
  model: string;
  label: string;
  available: boolean;
  reason?: string;
}

/** A starter base: a runtime from the directory with its models and honest status. */
export interface RuntimeBase {
  id: string;
  label: string;
  models: RuntimeBaseModel[];
  available: boolean;
  reason?: string;
  /** Whether a digital-human persona can be delivered on this base. */
  personaReachable: boolean;
  personaReason?: string;
}

const NO_PERSONA_CHANNEL = "这个运行时没有承载数字人人设的通道，只能直接使用。";

function modelStatus(
  entry: RuntimeDirectoryEntry,
  now: number,
): Pick<RuntimeBaseModel, "available" | "reason"> {
  if (entry.provider === "")
    return { available: false, reason: "当前不可用，请在模型设置里重新选择。" };
  if (entry.workspaceVersionExpiresAt !== undefined && entry.workspaceVersionExpiresAt <= now)
    return { available: false, reason: "需要重新核验当前工作区的运行时版本。" };
  return { available: true };
}

/**
 * Group the picker snapshot into starter bases. Pure and read-only: browsing or
 * refreshing never writes anything. Order follows the snapshot.
 */
export function runtimeBasesFromDirectory(
  entries: readonly RuntimeDirectoryEntry[],
  now = Date.now(),
): RuntimeBase[] {
  const bases = new Map<string, RuntimeBase>();
  for (const entry of entries) {
    const id = executionRuntimeId(entry.key);
    const parsed = parseExternalRuntimeModelKey(entry.key);
    let base = bases.get(id);
    if (!base) {
      const personaReachable = id === "native" || isBuiltinRuntimeId(id);
      base = {
        id,
        label: id === "native" ? "CodeShell" : (entry.providerLabel ?? id),
        models: [],
        available: false,
        personaReachable,
        ...(personaReachable ? {} : { personaReason: NO_PERSONA_CHANNEL }),
      };
      bases.set(id, base);
    }
    const status = modelStatus(entry, now);
    base.models.push({
      key: entry.key,
      model: parsed ? (parsed.model ?? "") : entry.key,
      label: entry.label,
      ...status,
    });
  }
  for (const base of bases.values()) {
    base.available = base.models.some((model) => model.available);
    if (!base.available) base.reason = base.models[0]?.reason ?? "当前没有可用的模型。";
  }
  return [...bases.values()];
}

/**
 * Host-side re-check before a profile with a runtime preference is saved: the
 * base must be in the approved directory snapshot, able to carry a persona, and
 * (when named) offer the model. Anything else is refused with a specific reason.
 */
export function assertProfileRuntimeReachable(
  runtime: ProfileRuntimePreference | undefined,
  entries: readonly RuntimeDirectoryEntry[],
  now = Date.now(),
): void {
  if (!runtime || runtime.id === "native") return;
  const base = runtimeBasesFromDirectory(entries, now).find(
    (candidate) => candidate.id === runtime.id,
  );
  if (!base) throw new Error(`执行底座 ${runtime.id} 不在本机已批准的运行时目录中。`);
  if (!base.personaReachable) throw new Error(base.personaReason ?? NO_PERSONA_CHANNEL);
  if (!base.available) throw new Error(base.reason ?? `执行底座 ${runtime.id} 当前不可用。`);
  if (
    runtime.model &&
    !base.models.some((model) => model.available && model.model === runtime.model)
  )
    throw new Error(`执行底座 ${runtime.id} 当前不提供模型 ${runtime.model}。`);
}
