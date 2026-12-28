export function normalizeReplyAttachmentPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return undefined;
  const paths: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return undefined;
    const path = entry.trim();
    if (!path || path.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(path)) return undefined;
    paths.push(path);
  }
  return new Set(paths).size === paths.length ? paths : undefined;
}

export function normalizeReplyButton(value: unknown): { text: string; url: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "text" && key !== "url") ||
    typeof record.text !== "string" ||
    !record.text.trim() ||
    record.text.length > 80 ||
    /[\u0000-\u001f\u007f]/u.test(record.text) ||
    typeof record.url !== "string" ||
    record.url.length > 2_048 ||
    record.url !== record.url.trim()
  ) {
    return undefined;
  }
  try {
    const url = new URL(record.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  } catch {
    return undefined;
  }
  return { text: record.text.trim(), url: record.url };
}
