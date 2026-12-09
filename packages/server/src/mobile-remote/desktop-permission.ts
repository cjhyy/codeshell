import { SettingsManager } from "@cjhyy/code-shell-core";

/** Read the same user and project settings layers the desktop composer uses. */
export function desktopDefaultPermission(cwd: string, trustedProject: boolean) {
  const manager = new SettingsManager(cwd, "full");
  const user = manager.getRawForScope("user");
  const project = cwd && trustedProject ? manager.getRawForScope("project", cwd) : {};
  const settings = { ...user, ...project };
  const permissions = settings.permissions as { defaultMode?: unknown } | undefined;
  switch (settings.permissionMode ?? permissions?.defaultMode) {
    case "bypass":
    case "bypassPermissions":
      return "bypassPermissions";
    case "accept_edits":
    case "acceptEdits":
      return "acceptEdits";
    case "plan":
      return "plan";
    default:
      return "default";
  }
}
