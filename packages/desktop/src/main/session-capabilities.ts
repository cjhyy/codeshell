import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import type { ExternalRuntimeDescriptor } from "@cjhyy/code-shell-capability-coding/external-runtimes";

/** Declared operations, independent of the list of selectable models. */
export function externalSessionCapabilities(descriptor: ExternalRuntimeDescriptor): SessionRuntimeCapabilities {
  const mapped = descriptor.permissions === "host-mapped";
  return {
    permissionModes: mapped ? ["default", "acceptEdits", "dontAsk", "auto", "bypassPermissions", "plan"]
      : descriptor.options.includes("plan") ? ["default", "plan"] : ["default"],
    goal: mapped,
    answerRunningGoal: mapped && descriptor.capabilities.steer === true,
    append: descriptor.sessionOperations?.append === true,
    handoff: true, quickChat: false, effort: false, compact: false,
  };
}
