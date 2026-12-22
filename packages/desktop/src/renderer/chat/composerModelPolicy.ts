import {
  isExternalRuntimeModelKey,
  parseExternalRuntimeModelKey,
} from "../../shared/external-runtime-models";
import type { ModelOption } from "./ModelPill";
import type { PermissionMode } from "./PermissionPill";

/**
 * What the composer may send with the selected model. `activeModel` is the
 * Host-reported row (catalog or `modelInfo`); when it is missing, capabilities
 * are unknown. Built-in runtimes (Codex / Claude Code) are Host-mapped and take
 * Goal and every permission mode, so a row the catalog is still re-reading
 * never blocks them. Only a user-described runtime (`runtimeId`, a reviewed
 * bridge that may lack Goal) keeps the conservative default until known.
 */
export function composerModelPolicy(input: {
  activeModelKey: string | null;
  activeModel: Pick<ModelOption, "permissionModes" | "supportsGoal"> | undefined;
  goalActive: boolean;
  permissionMode: PermissionMode | null | undefined;
}): {
  supportsGoal: boolean;
  permissionModes?: ModelOption["permissionModes"];
  error?: "noGoal" | "permissionMismatch";
} {
  const { activeModel, activeModelKey } = input;
  const external = isExternalRuntimeModelKey(activeModelKey);
  const unknownBridge =
    external && !activeModel && !!parseExternalRuntimeModelKey(activeModelKey)?.runtimeId;
  const permissionModes =
    activeModel?.permissionModes ?? (unknownBridge ? (["default"] as const) : undefined);
  const supportsGoal = activeModel ? activeModel.supportsGoal !== false : !unknownBridge;
  const error =
    external && !supportsGoal && input.goalActive
      ? "noGoal"
      : permissionModes && !permissionModes.includes(input.permissionMode ?? "default")
        ? "permissionMismatch"
        : undefined;
  return { supportsGoal, ...(permissionModes && { permissionModes }), ...(error && { error }) };
}
