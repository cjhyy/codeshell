import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import type { PermissionMode } from "./PermissionPill";

const modes = {
  plan: "plan", default: "default", accept_edits: "acceptEdits", bypass: "bypassPermissions",
} as const;

/** Missing capabilities are pending, including when a model row happens to be cached. */
export function composerModelPolicy(input: {
  capabilities?: SessionRuntimeCapabilities | null;
  goalActive: boolean;
  permissionMode: PermissionMode | null | undefined;
}) {
  const caps = input.capabilities;
  const permissionModes = (Object.keys(modes) as PermissionMode[])
    .filter(mode => caps?.permissionModes.includes(modes[mode]));
  const error = !caps ? "pending" as const
    : input.goalActive && !caps.goal ? "noGoal" as const
    : !permissionModes.includes(input.permissionMode ?? "default") ? "permissionMismatch" as const
    : undefined;
  return { supportsGoal: !!caps?.goal, permissionModes, error };
}
