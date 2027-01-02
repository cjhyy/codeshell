import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import {
  isSessionModelKey,
  parseExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import { nativeSessionCapabilities } from "@cjhyy/code-shell-host/session-v2";
import {
  builtinExternalRuntimes,
  type ExternalRuntimeDescriptor,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";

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

/**
 * What the runtime behind a model can do, the same for every window and phone.
 * `null`: no runtime here answers for the key, so nothing may be assumed about it.
 */
export function modelCapabilities(
  model: string | null,
  descriptor: (key: string) => ExternalRuntimeDescriptor | undefined = builtinRuntime,
): SessionRuntimeCapabilities | null {
  if (!model) return nativeSessionCapabilities();
  if (!isSessionModelKey(model)) return null;
  if (!parseExternalRuntimeModelKey(model))
    return model.startsWith("external-runtime/") ? null : nativeSessionCapabilities();
  const declared = descriptor(model);
  return declared ? externalSessionCapabilities(declared) : null;
}

/**
 * A runtime that is already bound keeps taking messages and stops when its
 * descriptor is gone or its model was never recorded. It only loses what has to be declared.
 */
export function boundCapabilities(
  declared: SessionRuntimeCapabilities | null,
  goalTools = true,
): SessionRuntimeCapabilities {
  return {
    ...(declared ?? nativeSessionCapabilities()),
    append: declared?.append === true,
    goal: goalTools && declared?.goal === true,
  };
}

function builtinRuntime(key: string) {
  const parsed = parseExternalRuntimeModelKey(key);
  return parsed && !parsed.runtimeId ? builtinExternalRuntimes.get(parsed.kind) : undefined;
}
