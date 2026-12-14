import { SessionManager, SettingsManager, type SettingsScope } from "@cjhyy/code-shell-core";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import { canonicalKey } from "@cjhyy/code-shell-core/internal";
import { resolveExternalRuntimeSessionProfile } from "./external-runtime-profile.js";

export type ExternalRuntimeSourceContext = Pick<ToolContext, "workspaceProfileName"> &
  Required<Pick<ToolContext, "isSourceProfileCurrent">>;

/** Capture once per logical Run, after its business Session has been persisted. */
export function createExternalRuntimeSourceContext(input: {
  sessionId: string;
  cwd: string;
  settingsScope?: SettingsScope;
  sessions?: Pick<SessionManager, "readSessionState">;
}): ExternalRuntimeSourceContext {
  const { sessionId, cwd } = input;
  const sessions = input.sessions ?? new SessionManager();
  const settingsScope = input.settingsScope ?? "full";
  const cwdKey = canonicalKey(cwd);
  const read = () => {
    const state = sessions.readSessionState(sessionId);
    if (
      !state ||
      state.sessionId !== sessionId ||
      typeof state.cwd !== "string" ||
      !state.cwd ||
      !Number.isFinite(state.startedAt) ||
      canonicalKey(state.cwd) !== cwdKey ||
      canonicalKey(cwd) !== cwdKey
    ) {
      return undefined;
    }
    const { choice, ...selection } = resolveExternalRuntimeSessionProfile(
      state,
      cwd,
      new SettingsManager(cwd, settingsScope),
    );
    // An unavailable selection revokes source access.
    if (selection.name && !selection.profile) return undefined;
    return {
      // The source tools' legacy field treats undefined as project inheritance.
      // An empty override suppresses that lookup; the Session still stores { kind: "none" }.
      name: choice?.kind === "none" ? "" : selection.name,
      fingerprint: JSON.stringify({
        startedAt: state.startedAt,
        choiceKind: choice?.kind,
        selection,
      }),
    };
  };
  let captured: ReturnType<typeof read>;
  try {
    captured = read();
  } catch {
    // Persisted Session/Profile authority must be readable before granting access.
  }
  let revoked = !captured;
  return {
    workspaceProfileName: captured?.name,
    isSourceProfileCurrent() {
      if (revoked) return false;
      try {
        revoked = read()?.fingerprint !== captured!.fingerprint;
      } catch {
        revoked = true;
      }
      return !revoked;
    },
  };
}
