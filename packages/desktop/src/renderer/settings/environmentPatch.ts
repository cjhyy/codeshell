function values(text: string): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return env;
}

/** Settings merge by key. Delete only lines the editor actually removed. */
export function environmentPatch(before: string, after: string): Record<string, string | null> {
  const prior = values(before);
  const next = values(after);
  const changes: Record<string, string | null> = Object.create(null);
  for (const key of new Set([...Object.keys(prior), ...Object.keys(next)])) {
    if (next[key] !== prior[key]) changes[key] = next[key] ?? null;
  }
  return changes;
}
