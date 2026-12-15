/** The model can request an identity, never a launch configuration. */
export type PetExecutionTarget =
  | { kind: "runtime"; id: string }
  | { kind: "profile"; name: string };

export type PetExecutionOption = PetExecutionTarget & {
  unavailable?: "unsupported" | "model" | "permissions";
};

/** Host-only pin. The digest binds the actual workspace and model, without configuration data. */
export interface PetExecutionBinding {
  runtimeId: string;
  modelKey: string;
  choice: string;
  basis: string;
  sessionStartedAt?: number;
}

export function isPetRuntimeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z][a-z0-9-]{0,62}$/.test(value) &&
    value !== "codeshell" &&
    value !== "claude"
  );
}

function profileName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

export function isPetExecutionTarget(value: unknown): value is PetExecutionTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const t = value as Record<string, unknown>;
  return (
    Object.keys(t).length === 2 &&
    ((t.kind === "runtime" && isPetRuntimeId(t.id)) ||
      (t.kind === "profile" && profileName(t.name)))
  );
}

export function samePetTarget(a?: PetExecutionTarget, b?: PetExecutionTarget): boolean {
  if (!a || !b) return a === b;
  return a.kind === "runtime"
    ? b.kind === "runtime" && a.id === b.id
    : b.kind === "profile" && a.name === b.name;
}

export function petExecutionOptions(value: unknown): PetExecutionOption[] | undefined {
  if (!Array.isArray(value) || value.length > 128) return;
  const result: PetExecutionOption[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const { unavailable, ...target } = item;
    if (!isPetExecutionTarget(target) || result.some((other) => samePetTarget(other, target)))
      return;
    if (unavailable !== undefined && !["unsupported", "model", "permissions"].includes(unavailable))
      return;
    result.push(Object.freeze({ ...target, ...(unavailable && { unavailable }) }));
  }
  return result;
}

export function validPetExecutionBinding(
  target: PetExecutionTarget,
  value: unknown,
): value is PetExecutionBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  return (
    Object.keys(b).every((k) =>
      ["runtimeId", "modelKey", "choice", "basis", "sessionStartedAt"].includes(k),
    ) &&
    (b.sessionStartedAt === undefined ||
      (typeof b.sessionStartedAt === "number" &&
        Number.isSafeInteger(b.sessionStartedAt) &&
        b.sessionStartedAt > 0)) &&
    isPetRuntimeId(b.runtimeId) &&
    typeof b.modelKey === "string" &&
    b.modelKey.length > 0 &&
    b.modelKey.length <= 512 &&
    b.modelKey.trim() === b.modelKey &&
    !/[\u0000-\u001f\u007f]/.test(b.modelKey) &&
    typeof b.basis === "string" &&
    /^[a-f0-9]{64}$/.test(b.basis) &&
    typeof b.choice === "string" &&
    (b.choice === "none" ||
      b.choice === "inherit" ||
      (b.choice.startsWith("profile:") && profileName(b.choice.slice(8)))) &&
    (target.kind === "profile" ? b.choice === "profile:" + target.name : b.runtimeId === target.id)
  );
}
