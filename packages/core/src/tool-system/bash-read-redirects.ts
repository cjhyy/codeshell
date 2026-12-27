/**
 * Narrow shell shapes that the Bash classifier can tell from arbitrary redirection
 * or directory changes.
 *
 * Read-only redirections, which a command that only reads may have (see
 * classifyBashCommand):
 *   - input from a plain path: `cmd < file`, `cmd 0< file` (not /dev/tcp|udp)
 *   - output discards: `>/dev/null`, `1>/dev/null`, `2>/dev/null`, `&>/dev/null`
 *     (and the `>>` spellings, which are equally inert for /dev/null)
 *   - stream merges: `2>&1`, `1>&2`, `>&2`
 *
 * Output to a file with a plain name is recognized as well, and reported as such:
 * it writes, but what the command is and where it ends stays clear.
 *
 * Everything else is not recognized: heredocs `<<`, here-strings `<<<`, `<>`,
 * `<&`/other fd duplication, `>|`, process substitution, and any target containing
 * substitutions or globs.
 */

/** A recognized redirection starting at a `<`, `>` or `&>` operator. */
export interface Redirect {
  /** Index just past the redirection target. */
  end: number;
  /** Number of trailing fd-number characters in the pending word buffer. */
  fdPrefixLength: number;
  /** The file of an input redirection. */
  input?: string;
  /** The file of an output redirection, with variables as written. */
  output?: string;
}

const BARE_PLAIN_WORD = /^[\p{L}\p{N}_~./@%+,:=-]+$/u;

/** Characters that may legally follow a redirection target. */
function isWordBoundary(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch) || ";&|<>)".includes(ch);
}

/**
 * True when `raw` is a single shell word that expands to itself: a bare word of
 * ordinary path characters, or a quoted string with no expansion or escape
 * syntax (in fish a backslash also escapes inside single quotes). Leading `~`
 * (tilde expansion) is allowed, as it is for ordinary read arguments.
 */
export function isPlainShellWord(raw: string): boolean {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return !/['\\\p{Cc}]/u.test(raw.slice(1, -1));
  }
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return !/["$`\\!\p{Cc}]/u.test(raw.slice(1, -1));
  }
  return BARE_PLAIN_WORD.test(raw);
}

function unquote(raw: string): string {
  return /^(['"]).*\1$/s.test(raw) ? raw.slice(1, -1) : raw;
}

/** Read one redirection target word; null when it is not a plain word. */
function readPlainWord(
  input: string,
  start: number,
  isPlain = isPlainShellWord,
): { raw: string; end: number } | null {
  let j = start;
  while (input[j] === " " || input[j] === "\t") j++;
  const first = input[j];
  let end: number;
  if (first === "'" || first === '"') {
    const close = input.indexOf(first, j + 1);
    if (close < 0) return null;
    end = close + 1;
  } else {
    end = j;
    while (end < input.length && !isWordBoundary(input[end]) && !"'\"".includes(input[end])) {
      end++;
    }
  }
  const raw = input.slice(j, end);
  if (raw.length === 0 || !isWordBoundary(input[end]) || !isPlain(raw)) return null;
  return { raw, end };
}

/** The name of a file to write, which may hold variables: `"$HOME/out.log"`. */
function isOutputWord(raw: string): boolean {
  const variable = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/g;
  return isPlainShellWord(raw.startsWith("'") ? raw : raw.replace(variable, "_"));
}

/**
 * Try to consume a redirection whose operator starts at `start` (`<`, `>`, or the
 * `&` of `&>`). `pending` is the current unflushed word buffer, used to recognize
 * a standalone fd number such as the `2` in `ls 2>/dev/null`. Returns null for
 * anything not on the allowlist.
 */
export function matchRedirect(input: string, start: number, pending: string): Redirect | null {
  let fd = "";
  let fdPrefixLength = 0;
  let op = start;
  if (input[start] === "&") {
    fd = "&";
    op = start + 1;
    if (input[op] !== ">") return null;
  } else {
    const digits = /(?:^|\s)(\d+)$/.exec(pending);
    if (digits) {
      fd = digits[1];
      fdPrefixLength = fd.length;
    }
  }

  if (input[op] === "<") {
    if (fd !== "" && fd !== "0") return null;
    // `<<` heredoc, `<<<` here-string, `<&` dup, `<>` read-write, `<(` process substitution.
    if ("<&>(".includes(input[op + 1] ?? "")) return null;
    const word = readPlainWord(input, op + 1);
    const file = word && unquote(word.raw);
    // Bash itself opens a network socket for `< /dev/tcp/host/port`.
    if (!word || !file || /^\/+dev\/+(?:tcp|udp)\//.test(file)) return null;
    return { end: word.end, fdPrefixLength, input: file };
  }

  if (input[op] !== ">") return null;
  let j = op + 1;
  const append = input[j] === ">";
  if (append) j++;
  if (input[j] === "&") {
    if (append || fd === "&") return null;
    const dup = /^\d+/.exec(input.slice(j + 1))?.[0];
    if (!dup || !isWordBoundary(input[j + 1 + dup.length])) return null;
    const merge = (fd === "2" && dup === "1") || ((fd === "" || fd === "1") && dup === "2");
    return merge ? { end: j + 1 + dup.length, fdPrefixLength } : null;
  }
  // `>|` clobber and `>(` process substitution never qualify.
  if (input[j] === "|" || input[j] === "(") return null;
  if (fd !== "" && fd !== "1" && fd !== "2" && fd !== "&") return null;
  const word = readPlainWord(input, j, isOutputWord);
  const file = word && unquote(word.raw);
  if (!word || !file) return null;
  return { end: word.end, fdPrefixLength, ...(file === "/dev/null" ? {} : { output: file }) };
}

/**
 * True for `cd` to a plain directory (or bare `cd` / `cd -`). The Bash tool
 * spawns a fresh shell per call, so the directory change only affects the
 * rest of the same command line.
 */
export function isPlainCdSegment(segment: string): boolean {
  const match = /^cd(?:\s+(.*))?$/s.exec(segment.trim());
  if (!match) return false;
  const arg = match[1]?.trim();
  if (arg === undefined || arg === "" || arg === "-") return true;
  const word = readPlainWord(arg, 0);
  if (!word || word.end !== arg.length) return false;
  return !unquote(word.raw).startsWith("-");
}
