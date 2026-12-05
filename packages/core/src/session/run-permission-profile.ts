import { z } from "zod";
import { permissionModes } from "../permission-mode.js";
import type { SessionState } from "../types.js";

const sandboxMode = z.enum(["off", "auto", "seatbelt", "bwrap"]);
export const RUN_PROFILE_TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const MAX_RECORDED_TOOLS = 128;
const RunSandboxProfileSchema = z.object({
  name: z.enum(["configured", "offline-shell"]),
  managedOfflineShell: z.boolean(),
  requestedMode: sandboxMode,
  effectiveMode: sandboxMode,
  backend: z.enum(["off", "seatbelt", "bwrap"]),
  requestedNetwork: z.enum(["allow", "deny"]),
  effectiveNetwork: z.enum(["allow", "deny", "unrestricted"]),
});
export type RunSandboxProfile = z.infer<typeof RunSandboxProfileSchema>;

const RunPermissionProfileSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1).max(160),
  permissionMode: z.enum(permissionModes),
  planMode: z.boolean(),
  sandbox: RunSandboxProfileSchema,
  eligibleTools: z.array(z.string().regex(RUN_PROFILE_TOOL_NAME)).max(MAX_RECORDED_TOOLS),
  eligibleToolCount: z.number().int().nonnegative(),
});
export type RunPermissionProfile = z.infer<typeof RunPermissionProfileSchema>;

/** Persistence is evidence of what the native run resolved, never a grant. */
export function readRunPermissionProfile(
  state: Pick<SessionState, "runId" | "runPermissionProfile">,
): RunPermissionProfile | null {
  const parsed = RunPermissionProfileSchema.safeParse(state.runPermissionProfile);
  if (!parsed.success || parsed.data.runId !== state.runId) return null;
  const { sandbox, eligibleTools, eligibleToolCount } = parsed.data;
  if (
    eligibleTools.length > eligibleToolCount ||
    (sandbox.backend === "off") !== (sandbox.effectiveNetwork === "unrestricted") ||
    (sandbox.name === "offline-shell" && sandbox.effectiveNetwork !== "deny") ||
    (sandbox.managedOfflineShell && sandbox.name !== "offline-shell")
  )
    return null;
  return parsed.data;
}
