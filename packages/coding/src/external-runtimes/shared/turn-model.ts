import type { StreamEvent } from "@cjhyy/code-shell-core/extension";

/**
 * The model an external CLI answers with. No effort: CodeShell does not pass
 * one to these CLIs, so none may be shown.
 */
export function reportedTurnModel(
  id: string,
  models: readonly { id: string; label: string }[] | undefined,
): Extract<StreamEvent, { type: "turn_model" }> {
  const name = models?.find((model) => model.id === id)?.label;
  return { type: "turn_model", id, ...(name ? { name } : {}) };
}
