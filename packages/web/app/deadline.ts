import { autoResolveText as sharedAutoResolveText } from "../src/approvalDeadline.js";
import { currentWorkbenchText, type WorkbenchText } from "./workbench-i18n.js";

export { formatRemaining, useNow } from "../src/approvalDeadline.js";

/** Countdown wording for a model question that auto-resolves at its deadline. */
export function autoResolveText(
  remainingMs: number,
  recommended: string | undefined,
  translate: WorkbenchText = currentWorkbenchText,
): string {
  return sharedAutoResolveText(remainingMs, recommended, (key, values) => translate(key, values));
}
