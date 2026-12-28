import type { PermissionMode } from "@cjhyy/code-shell-core";
import { isPermissionMode } from "@cjhyy/code-shell-core/session-v2";
import type { LocalSession } from "@cjhyy/code-shell-session-client";

/** Apply the same check to a flag, a saved default and an interactive change. */
export function terminalPermissionMode(mode: unknown): PermissionMode {
  if (!isPermissionMode(mode)) throw Error("Unknown permission mode");
  if (
    mode === "bypassPermissions" &&
    process.platform !== "win32" &&
    process.getuid?.() === 0 &&
    process.env.IS_SANDBOX !== "1"
  ) {
    throw Error("bypassPermissions cannot be used with root/sudo privileges for security reasons.");
  }
  return mode;
}

export async function readPermissionMode(client: Pick<LocalSession, "query">, sessionId?: string) {
  const { data } = await client.query("config", sessionId);
  const current = (data as { permissionMode?: unknown } | undefined)?.permissionMode;
  return isPermissionMode(current) ? current : undefined;
}

export async function switchPermissionMode(
  client: Pick<LocalSession, "configure" | "query">,
  sessionId: string | undefined,
  mode: PermissionMode,
): Promise<PermissionMode> {
  await client.configure({ sessionId, permissionMode: terminalPermissionMode(mode) });
  const current = await readPermissionMode(client, sessionId);
  if (current !== mode) throw Error("The session did not confirm the requested permission mode.");
  return current;
}
