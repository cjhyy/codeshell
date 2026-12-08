import type { CcCliKind } from "@codeshell/web/hooks/useRemoteApp";
import type { PhoneTranslate } from "./phone-messages";

export const cliKindNames: Record<CcCliKind, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

/** Why the phone cannot start a new computer-hosted CLI session now, if it cannot. */
export function cliCreateProblem(
  t: PhoneTranslate,
  state: {
    online: boolean;
    supported: boolean;
    projectPath?: string;
    probe?: { available: boolean; reason?: string } | null;
  },
): string | undefined {
  if (!state.online) return t("cliCreateOffline");
  if (!state.supported) return t("cliCreateUnsupported");
  if (!state.projectPath) return t("cliCreateNeedsProject");
  if (state.probe && !state.probe.available) return state.probe.reason || t("runtimeUnavailable");
  return undefined;
}
