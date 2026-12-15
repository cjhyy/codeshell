/**
 * Generic JSON extraction from LLM text output — strip markdown fences and
 * pull out the first balanced object/array. These are provider-agnostic and
 * live in core so any service or extension can consume them without importing
 * a product capability package.
 */

/** Whitespace other than a line feed, matching what `\s` allowed beside the fences. */
const isFenceSpace = (ch: string | undefined) => ch !== undefined && ch !== "\n" && /\s/.test(ch);

/**
 * The body between the first opening fence (```` ``` ```` or ```` ```json ````,
 * then optional whitespace and a newline) and the LAST ```` ``` ```` that has
 * only whitespace before it on its line. Same result as the greedy regex it
 * replaces, but with index scans: with no closing fence that regex retried
 * every opening fence across the rest of the text (quadratic).
 */
function greedyFencedBody(text: string): string | undefined {
  let bodyStart = -1;
  for (let open = text.indexOf("```"); open >= 0; open = text.indexOf("```", open + 1)) {
    let at = open + 3;
    if (text.startsWith("json", at)) {
      let afterTag = at + 4;
      while (isFenceSpace(text[afterTag])) afterTag++;
      if (text[afterTag] === "\n") {
        bodyStart = afterTag + 1;
        break;
      }
    }
    while (isFenceSpace(text[at])) at++;
    if (text[at] === "\n") {
      bodyStart = at + 1;
      break;
    }
  }
  if (bodyStart < 0) return undefined;
  // A later opening fence only starts later, so if no closing fence follows the
  // first opening, none follows any other.
  let close = text.lastIndexOf("```");
  for (; close >= bodyStart; close = text.lastIndexOf("```", close - 1)) {
    let newline = close - 1;
    while (newline >= bodyStart && isFenceSpace(text[newline])) newline--;
    if (newline >= bodyStart && text[newline] === "\n") return text.slice(bodyStart, newline);
    if (close === 0) break;
  }
  return undefined;
}

/** Extract JSON from text that might have markdown fences or surrounding text. */
export function extractJSON(text: string): string {
  // Try fenced code blocks, reaching to the LAST closing fence so nested
  // backticks stay inside the block.
  const fenced = greedyFencedBody(text);
  if (fenced !== undefined) return fenced.trim();

  // Try to find the outermost { ... } pair with balanced braces
  const start = text.indexOf("{");
  if (start !== -1) {
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    // Unbalanced — return from start to end as best effort
    return text.slice(start);
  }

  return text;
}

/** Extract a JSON array from text. */
export function extractJSONArray(text: string): string {
  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (fenced) return fenced[1].trim();

  // Return the FIRST balanced top-level array. A greedy /\[[\s\S]*\]/ spanned
  // to the last ']', merging two arrays (or trailing prose) into one invalid
  // blob. Scan for bracket balance, ignoring brackets inside strings.
  const balanced = firstBalancedArray(text);
  if (balanced) return balanced;

  return text;
}

function firstBalancedArray(text: string): string | undefined {
  const start = text.indexOf("[");
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined; // unbalanced
}
