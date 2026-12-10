/**
 * Deterministic list avatar for a project (or a session without one): a 2–3
 * character label and a soft pastel colour pair derived from a stable key, so
 * the same project always reads the same at a glance.
 */
export function avatarLabel(name: string): string {
  const text = name.trim();
  if (!text) return "?";
  const chars = Array.from(text);
  // CJK names read best as their first two characters.
  const cjk = chars.filter((c) => isCjk(c.codePointAt(0) ?? 0));
  if (cjk.length) return cjk.slice(0, 2).join("");
  // Words split on separators and camelCase boundaries: "code-shell" → "CS", "quantLab" → "QL".
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (words.length >= 2)
    return words
      .slice(0, 3)
      .map((w) => Array.from(w)[0]!.toUpperCase())
      .join("");
  // Other scripts fall back to the name's own first characters.
  const word = Array.from(words[0] ?? text);
  return (word[0]!.toUpperCase() + (word[1] ?? "").toLowerCase()).trim();
}

export function avatarColors(key: string): { background: string; foreground: string } {
  // FNV-1a: stable across runs and platforms.
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const hue = hash % 360;
  return { background: `hsl(${hue}, 55%, 80%)`, foreground: `hsl(${hue}, 45%, 26%)` };
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}
