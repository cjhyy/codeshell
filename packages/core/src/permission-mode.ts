export const permissionModes = [
  "default",
  "acceptEdits",
  "dontAsk",
  "bypassPermissions",
  "auto",
  "plan",
] as const;

export type PermissionMode = (typeof permissionModes)[number];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return permissionModes.some((mode) => mode === value);
}
