import type { Session } from "electron";
import { dlog } from "../desktop-logger.js";

/**
 * What a web page in the built-in browser may do without asking: what pages need
 * to work, and nothing that reads from this computer. Everything else is refused.
 */
const GRANTED: ReadonlySet<string> = new Set([
  // Copy buttons. The page can only write, and Chromium sanitizes what it writes.
  "clipboard-sanitized-write",
  // Full-screen video. It takes a click, and Escape leaves it.
  "fullscreen",
  // 3D viewers and maps. It takes a click, reports mouse movement only while this
  // page has focus, and Escape leaves it.
  "pointerLock",
  // Embedded sign-in frames, which need the cookies of their own site. The page
  // around the frame still cannot read them.
  "storage-access",
  "top-level-storage-access",
]);

/** Refusals already logged; a page that keeps asking must not fill the log. */
const logged = new Set<string>();
const MAX_LOGGED = 500;

function logRefusal(permission: string, requestingUrl: string): void {
  const origin = URL.canParse(requestingUrl) ? new URL(requestingUrl).origin : "";
  const refusal = `${permission} ${origin}`;
  if (logged.has(refusal) || logged.size >= MAX_LOGGED) return;
  logged.add(refusal);
  dlog("browser", "web_permission_refused", { permission, origin });
}

/**
 * Electron grants every permission a session has no handler for, so each session
 * that shows web pages needs this before its first page loads. Popups run in the
 * session of the page that opened them.
 */
export function installWebPermissions(session: Session): void {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const granted = GRANTED.has(permission);
    if (!granted) logRefusal(permission, details.requestingUrl);
    callback(granted);
  });
  session.setPermissionCheckHandler((_contents, permission) => GRANTED.has(permission));
}
