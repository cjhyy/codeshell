import type { BrowserSnapshot } from "@cjhyy/code-shell-core";

/** Bind the guard to this observation, including drivers that only flag sensitivity. */
export function protectedFieldRefs(snapshot: BrowserSnapshot): Set<string> {
  const refs = new Set<string>();
  for (const field of snapshot.elements) {
    if (!field.sensitive && !field.requiresHumanInput) continue;
    delete field.value;
    refs.add(field.ref);
  }
  return refs;
}

export const manualFieldResult = {
  ok: false,
  code: "NEEDS_HUMAN",
  retryable: false,
  detail: "This field requires human input.",
} as const;
