import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { runtimeModelEntries } from "../external-runtime-model-service.js";
import type { ExternalRuntimeModelEntry } from "@cjhyy/code-shell-core/browser/session";

/** Bundled fallback choices used by protocol and Desktop contracts. */
export function externalRuntimeModelEntries(
  available: readonly string[],
): ExternalRuntimeModelEntry[] {
  return builtinExternalRuntimes
    .list()
    .flatMap((descriptor) =>
      available.includes(descriptor.id) ? runtimeModelEntries(descriptor) : [],
    );
}
