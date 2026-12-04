/** Normalize provider finish reasons before deciding whether another model step is appropriate. */
export function classifyStop(reason: string | undefined): "truncated" | "refused" | "filtered" | "normal" {
  switch (reason) {
    case "length":
    case "max_tokens": return "truncated";
    case "refusal": return "refused";
    case "content_filter": return "filtered";
    default: return "normal";
  }
}

export function isTruncatedStop(stopReason: string | undefined): boolean {
  return classifyStop(stopReason) === "truncated";
}
