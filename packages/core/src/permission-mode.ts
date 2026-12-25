export const permissionModes = [
  "default",
  "acceptEdits",
  "dontAsk",
  "bypassPermissions",
  "auto",
  "plan",
] as const;

export type PermissionMode = (typeof permissionModes)[number];

/** What a run gets in the Session it creates when nothing names a permission. */
export const newSessionPermission: PermissionMode = "acceptEdits";

export function isPermissionMode(value: unknown): value is PermissionMode {
  return permissionModes.some((mode) => mode === value);
}
