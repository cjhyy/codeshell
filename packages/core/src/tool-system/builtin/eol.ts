/**
 * Line endings of the files that tools edit.
 *
 * The model writes LF, so text is looked up in the LF form of a file; an LF
 * `old_string` would never match a CRLF file otherwise. That form is not
 * written back: one file can mix CRLF, LF and lone CR, and converting it as a
 * whole changes lines that nobody asked to change. `editText` makes an edit that
 * was located in the LF form in the text as it is.
 */

/** Collapse all CRLF (and lone CR) to LF for comparison/replacement. */
export function toLf(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Puts `text` in place of the characters from `start` to `end` of a file's LF form. */
export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * Make edits, given in ascending order and without overlaps, in the text they
 * were located in. Everything they leave as it was keeps its line endings, and a
 * new line gets the ending of the line where the change starts.
 */
export function editText(original: string, edits: readonly TextEdit[]): string {
  const lf = toLf(original);
  const endings = original.match(/\r\n|\r|\n/g) ?? ["\n"];
  // How many line endings lie before the position reached in `lf`, where the
  // next one is, and by how many characters the original is longer up to there.
  let passed = 0;
  let next = lf.indexOf("\n");
  let extra = 0;
  const advance = (offset: number): number => {
    for (; next !== -1 && next < offset; next = lf.indexOf("\n", next + 1))
      extra += endings[passed++]!.length - 1;
    return offset + extra;
  };

  let result = "";
  const append = (part: string): void => {
    // A CR and an LF that meet would become one line ending, so the LF is made a CRLF.
    if (part.startsWith("\n") && result.endsWith("\r")) result += "\r";
    result += part;
  };
  let copied = 0;
  for (const { start, end, text } of edits) {
    const added = toLf(text);
    // What the edit repeats on either side of the change stays as it is.
    let head = 0;
    while (start + head < end && head < added.length && lf[start + head] === added[head]) head++;
    let tail = 0;
    while (
      start + head < end - tail &&
      head < added.length - tail &&
      lf[end - tail - 1] === added[added.length - tail - 1]
    )
      tail++;

    const from = advance(start + head);
    const ending = endings[passed] ?? endings[endings.length - 1]!;
    append(original.slice(copied, from));
    append(added.slice(head, added.length - tail).replaceAll("\n", ending));
    copied = advance(end - tail);
  }
  append(original.slice(copied));
  return result;
}
