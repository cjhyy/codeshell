/**
 * The applications computer use never touches on its own, and what allowing
 * each one means. The one list behind the check in Desktop main, the
 * confirmation card and the settings page. The user may open every entry,
 * for one call, for one Session or for good; all are closed by default.
 */

/**
 * `terminal`: commands typed there run outside CodeShell's permissions.
 * `system-auth`: the system's password, Touch ID and login dialogs.
 * `self`: CodeShell, including its own approval buttons and this setting.
 */
export type ProtectedAppRisk = "terminal" | "system-auth" | "self";

export const PROTECTED_APPS = [
  { id: "codeshell", name: "CodeShell", risk: "self" },
  { id: "com.apple.securityagent", name: "SecurityAgent", risk: "system-auth" },
  {
    id: "com.apple.security.authorizationhost",
    name: "Security Authorization Host",
    risk: "system-auth",
  },
  { id: "com.apple.coreauthui", name: "CoreAuthUI", risk: "system-auth" },
  {
    id: "com.apple.localauthentication.uiagent",
    name: "LocalAuthentication UIAgent",
    risk: "system-auth",
  },
  { id: "com.apple.loginwindow", name: "loginwindow", risk: "system-auth" },
  { id: "com.apple.terminal", name: "Terminal", risk: "terminal" },
  { id: "com.googlecode.iterm2", name: "iTerm2", risk: "terminal" },
  { id: "com.mitchellh.ghostty", name: "Ghostty", risk: "terminal" },
  { id: "dev.warp.warp-stable", name: "Warp", risk: "terminal" },
  { id: "org.alacritty", name: "Alacritty", risk: "terminal" },
  { id: "net.kovidgoyal.kitty", name: "kitty", risk: "terminal" },
  { id: "com.cmuxterm.app", name: "cmux", risk: "terminal" },
  { id: "com.github.wez.wezterm", name: "WezTerm", risk: "terminal" },
  { id: "co.zeit.hyper", name: "Hyper", risk: "terminal" },
  { id: "org.tabby", name: "Tabby", risk: "terminal" },
  { id: "com.raphaelamorim.rio", name: "Rio", risk: "terminal" },
  { id: "dev.commandline.waveterm", name: "Wave", risk: "terminal" },
] as const satisfies readonly { id: string; name: string; risk: ProtectedAppRisk }[];

export type ProtectedAppId = (typeof PROTECTED_APPS)[number]["id"];

/** Other builds of a listed application; each has a bundle id of its own. */
const OTHER_BUILDS = new Map<string, ProtectedAppId>([
  ["com.cmuxterm.app.debug", "com.cmuxterm.app"],
  ["com.cmuxterm.app.nightly", "com.cmuxterm.app"],
  ["com.cmuxterm.app.rc", "com.cmuxterm.app"],
  ["com.mitchellh.ghostty.debug", "com.mitchellh.ghostty"],
  ["dev.warp.warp-preview", "dev.warp.warp-stable"],
  ["dev.warp.warposs", "dev.warp.warp-stable"],
  ["net.kovidgoyal.kitty-quick-access", "net.kovidgoyal.kitty"],
]);

export function isProtectedAppId(value: unknown): value is ProtectedAppId {
  return PROTECTED_APPS.some(({ id }) => id === value);
}

export function protectedApp(id: ProtectedAppId) {
  return PROTECTED_APPS.find((app) => app.id === id)!;
}

/** The entry a bundle id belongs to. An unpackaged CodeShell runs as Electron. */
export function protectedAppOf(bundle: string): ProtectedAppId | undefined {
  const id = bundle.toLowerCase();
  if (
    id === "com.cjhyy.codeshell" ||
    id.startsWith("com.cjhyy.codeshell.") ||
    id === "com.github.electron"
  )
    return "codeshell";
  return isProtectedAppId(id) ? id : OTHER_BUILDS.get(id);
}

/** What the confirmation card reads from an approval request (`request.protectedApp`). */
export interface ProtectedAppPresentation {
  app: ProtectedAppId;
  action?: string;
}

export function readProtectedAppPresentation(value: unknown): ProtectedAppPresentation | undefined {
  const { app, action } = (value ?? {}) as { app?: unknown; action?: unknown };
  if (!isProtectedAppId(app)) return undefined;
  return { app, ...(typeof action === "string" ? { action } : {}) };
}
