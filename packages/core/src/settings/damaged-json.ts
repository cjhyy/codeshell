/**
 * Reads what it can of a settings file whose JSON has a mistake in it, so that
 * the mistake costs one setting instead of the whole file.
 *
 * Nothing is guessed: a value counts only when its own text is valid JSON. The
 * whole items of a list are kept, and the whole members of the file's object and
 * of `permissions`. Any other object is dropped with its mistake, because half of
 * a server or of a rule would mean something else.
 */
export interface DamagedJson {
  data: Record<string, unknown>;
  /** Where the first part that cannot be read starts, counted from 1. */
  at: { line: number; column: number };
  /** The text ends before its object does, so more may have been written there. */
  cutOff: boolean;
}

/** Which whole parts of a container with a mistake are still used. */
type Keep = "members" | "items" | "none";

/** How far to look for the exact place; what is nested deeper counts as one mistake. */
const MAX_DEPTH = 12;

export function readDamagedJson(text: string): DamagedJson {
  let mistake: number | undefined;
  let cutOff = false;
  /** Everything is visited in the order it is written, so the first call has the first mistake. */
  const wrong = (at: number): undefined => {
    mistake ??= at;
    return undefined;
  };

  const skipSpace = (from: number, to: number): number => {
    while (from < to && " \t\r\n".includes(text[from]!)) from += 1;
    return from;
  };
  /** The index after a string. Without its closing quote it ends with the line. */
  const afterString = (from: number): number => {
    for (let i = from + 1; i < text.length; i += 1) {
      if (text[i] === '"') return i + 1;
      if (text[i] === "\n") return i;
      if (text[i] === "\\" && text[i + 1] !== "\n") i += 1;
    }
    return text.length;
  };
  const parse = (from: number, to: number): { value: unknown } | undefined => {
    try {
      return { value: JSON.parse(text.slice(from, to)) };
    } catch {
      return undefined;
    }
  };

  /** The parts between the commas of the container that opens at `open`. */
  const partsOf = (open: number) => {
    const parts: [from: number, to: number][] = [];
    let from = open + 1;
    let depth = 0;
    for (let i = from; i < text.length; i += 1) {
      const char = text[i]!;
      if (char === '"') i = afterString(i) - 1;
      else if ("{[".includes(char)) depth += 1;
      else if (char === "," && depth === 0) {
        parts.push([from, i]);
        from = i + 1;
      } else if ("}]".includes(char)) {
        if (depth === 0) return { parts: [...parts, [from, i] as const], end: i };
        depth -= 1;
      }
    }
    cutOff = true;
    return { parts: [...parts, [from, text.length] as const], end: text.length };
  };

  const readContainer = (open: number, depth: number, keep: Keep) => {
    const list = text[open] === "[";
    const { parts, end } = partsOf(open);
    const items: unknown[] = [];
    const members: [string, unknown][] = [];
    for (const [from, to] of parts) {
      const start = skipSpace(from, to);
      if (start === to) {
        // `{}` and `[]` have one empty part; any other one is a comma too many.
        if (parts.length > 1) wrong(from === open + 1 ? to : from - 1);
      } else if (list) {
        const item = readValue(start, to, depth + 1, "none");
        if (item) items.push(item.value);
      } else {
        const nameEnd = text[start] === '"' ? afterString(start) : start;
        const name = parse(start, nameEnd);
        const colon = skipSpace(nameEnd, to);
        if (!name || text[colon] !== ":") {
          wrong(name ? colon : start);
          continue;
        }
        const key = String(name.value);
        const inside = depth === 0 && key === "permissions" ? "members" : "items";
        const member = readValue(colon + 1, to, depth + 1, keep === "members" ? inside : "none");
        if (member) members.push([key, member.value]);
      }
    }
    if (text[end] !== (list ? "]" : "}")) wrong(end);
    const value = list
      ? keep === "items" && items
      : keep === "members" && Object.fromEntries(members);
    return { end: Math.min(end + 1, text.length), value: value || undefined };
  };

  const readValue = (
    from: number,
    to: number,
    depth: number,
    keep: Keep,
  ): { value: unknown } | undefined => {
    const whole = parse(from, to);
    if (whole) return whole;
    const start = skipSpace(from, to);
    if (start === to || !"{[".includes(text[start]!) || depth > MAX_DEPTH) return wrong(start);
    const { end, value } = readContainer(start, depth, keep);
    const rest = skipSpace(end, to);
    if (rest < to) return wrong(rest);
    return value && { value };
  };

  const start = skipSpace(0, text.length);
  let data: Record<string, unknown> = {};
  if (text[start] === "{") {
    const root = readContainer(start, 0, "members");
    data = root.value as Record<string, unknown>;
    wrong(skipSpace(root.end, text.length));
  } else {
    cutOff = start === text.length;
    wrong(start);
  }
  const before = text.slice(0, mistake).split("\n");
  return { data, at: { line: before.length, column: before.at(-1)!.length + 1 }, cutOff };
}
