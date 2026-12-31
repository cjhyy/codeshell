import { translate } from "../i18n/translate";
import { loadUILanguage } from "../uiLanguage";

const lineBreak = /\r\n?|\n/;

export function envTextOf(value: Record<string, string>): string {
  // Normalize before joining so a trailing CR cannot absorb the next separator.
  return Object.entries(value)
    .map(([name, raw]) => name + "=" + raw.replace(/\r\n?/g, "\n"))
    .join("\n");
}

function invalidLine(index: number): never {
  throw new Error(
    translate(loadUILanguage(), "settingsX.adv.invalidEnvLine", { line: String(index + 1) }),
  );
}

export function environmentValues(
  prior: Record<string, string>,
  text: string,
): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  // Textarea edits normalize CRLF and CR. Compare logical lines but retain
  // the exact stored value, including the original line endings.
  const lines = text.split(lineBreak);
  const edited = new Map<string, number>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const name = line.split("=", 1)[0]!;
    if (Object.hasOwn(prior, name)) {
      const value = prior[name]!;
      const original = (name + "=" + value).split(lineBreak);
      if (original.every((part, offset) => part === lines[index + offset])) {
        env[name] = value;
        index += original.length - 1;
        continue;
      }
      if (original.length > 1 && line === original[0]) invalidLine(index);
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) invalidLine(index);
    edited.set(trimmed, index);
    env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  // Removing or replacing a whole block is valid. A leftover continuation
  // that looks like a new assignment must not become a separate variable.
  for (const [name, value] of Object.entries(prior)) {
    if (env[name] === value || !lineBreak.test(value)) continue;
    for (const part of value.split(lineBreak).slice(1)) {
      const index = edited.get(part.trim());
      if (index !== undefined) invalidLine(index);
    }
  }
  return env;
}

/** Settings merge by key. Delete only lines the editor actually removed. */
export function environmentPatch(
  prior: Record<string, string>,
  after: string,
): Record<string, string | null> {
  const next = environmentValues(prior, after);
  const changes: Record<string, string | null> = Object.create(null);
  for (const key of new Set([...Object.keys(prior), ...Object.keys(next)])) {
    if (next[key] !== prior[key]) changes[key] = next[key] ?? null;
  }
  return changes;
}
