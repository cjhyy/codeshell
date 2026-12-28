/** The model a configure reply names. A reply that names none switched nothing. */
export function confirmedModel(reply: unknown): { model: string; maxContextTokens?: number } {
  const { model, maxContextTokens } = (reply ?? {}) as Record<string, unknown>;
  if (typeof model !== "string" || !model) throw new Error("server did not confirm switch");
  return typeof maxContextTokens === "number" ? { model, maxContextTokens } : { model };
}
