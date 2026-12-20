import type { codexItemPresentation } from "@cjhyy/code-shell-core/extension";

type Presentation = ReturnType<typeof codexItemPresentation>;

/**
 * An external CLI's own identity for a Session item: a Codex item id, a
 * Claude API message id (with the original content-block index), or a
 * `tool_use` id. The same content arriving from another source carries the
 * same identity, which is what lets the fold recognize it.
 */
export function externalItemSource(itemId: string, blockIndex?: number) {
  return {
    channel: "externalRuntime" as const,
    itemId,
    ...(blockIndex !== undefined ? { blockIndex } : {}),
  };
}

/**
 * The fold hides a `subAgent` or `todoList` call until agent or task lifecycle
 * events adopt it. An external CLI stream that produces no such events keeps
 * the call as a visible generic tool, so its arguments and result never vanish.
 */
export function visiblePresentation(presentation: Presentation): Presentation {
  return presentation === "subAgent" || presentation === "todoList" ? "toolCall" : presentation;
}
