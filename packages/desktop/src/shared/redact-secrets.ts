/**
 * Mask values of secret-bearing keys before log data is persisted. The desktop
 * logger wrote renderer-supplied data verbatim, which could leak credentials
 * into the log file (review-2026-05-30, security). Redacts by KEY name and
 * recurses through objects/arrays, leaving non-secret fields intact for
 * debugging. The approval log masks what it keeps with the same rules
 * ({@link redactText}). No Node-only dependency: Main, the Host and the
 * renderer can all use it.
 */

// Substring keywords that are unambiguous on their own.
const SECRET_SUBSTRING =
  /(password|passwd|secret|token|apikey|api[_-]?key|credential|bearer|authorization)/i;
// "auth" only as its own segment (auth, authToken, x-auth) — NOT "author"/
// "authors". Split the key into case/separator parts and match a whole part.
function looksSecret(key: string): boolean {
  if (SECRET_SUBSTRING.test(key)) return true;
  const parts = key
    .replace(/([a-z])([A-Z])/g, "$1 $2") // camelCase → spaces
    .split(/[\s._-]+/);
  return parts.some((p) => p.toLowerCase() === "auth");
}

const MASK = "[REDACTED]";

// Content-level scrub for secrets that ride inside a STRING value under a
// non-secret key name — e.g. the bridge logs a whole worker→renderer JSON-RPC
// line under `raw`, and a short UseCredential token (`{"value":"ghp_…"}`) fits
// under the 200-char preview and slips past key-name redaction (F2). These
// patterns are deliberately high-confidence so ordinary log text isn't mangled:
//   1. a private key block (to its end line, or to the end of a cut text)
//   2. a quoted value under a quoted key that looks secret (token/secret/apiKey/
//      authorization/credential/password/value): JSON, a Python dict, a Ruby
//      or PHP hash (`=>`), or the curly and full-width quotes and colon a
//      Chinese input method types
//   3. a <key>=<value> / <key>: <value> whose KEY looks secret, the value
//      quoted or not; an Authorization value is masked with its scheme
//   4. a list under a key that looks secret (not a bare `value`), whole
//   5. the password in a URL's `user:password@`, and a MySQL/MariaDB
//      client's `-p<password>`
//   6. common prefixed credential tokens (ghp_/gho_/sk-/xoxb-/AIza/Bearer …),
//      JSON Web Tokens and AWS access key ids
// A quoted value runs to its closing quote, or to the end of its line or of a
// cut text; a list runs to the bracket that ends it, across lines, or to the
// end of its line if none does. An empty value, or one a command fills in
// (`$(…)`, backticks), shows no secret and is left to read.
//
// The Host masks every approval request it logs, so no text may make this
// slow. Each variable-length part has an upper bound, or ends a match that
// cannot fail from there, or (in a token) begins only where a run of its
// characters begins: no stretch of text is read more than a bounded number
// of times, and the time grows with the text's length. A value that ends its
// match has no bound: nothing after it can fail, and a bound would show the
// rest of a long one.
const KEY_WORDS = "token|secret|api[_-]?key|apikey|password|passwd|credential|authorization|bearer";
const QUOTES = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["＂", "＂"],
] as const;
const CLOSING: Record<string, string> = Object.fromEntries(QUOTES);
const OPENING_QUOTES = QUOTES.map(([open]) => open).join("");
// A quoted item of a list, empty or not.
const quotedItem = (open: string, close: string) => `${open}[^${close}\\n]*${close}?`;
// A quoted value to mask: not empty, and not a command's output.
const quotedValue = (open: string, close: string) => `${open}(?!\\$\\(|\`)[^${close}\\n]+${close}?`;
// A key holds neither of its quotes: an opening quote starts the next key.
const quotedKey = (words: string) =>
  QUOTES.map(
    ([open, close]) =>
      `${open}[^${open}${close}\\n]{0,128}(?:${words})[^${open}${close}\\n]{0,128}${close}`,
  ).join("|");
const QUOTED_KEY = quotedKey(`${KEY_WORDS}|value`);
const QUOTED_VALUE = QUOTES.map(([open, close]) => quotedValue(open, close)).join("|");
const QUOTED_ITEM = QUOTES.map(([open, close]) => quotedItem(open, close)).join("|");
const KEY_NAME = `[A-Za-z0-9_]{0,64}(?:${KEY_WORDS})[A-Za-z0-9_]{0,64}`;
// `:`, `=`, a full-width `：`, or Ruby's and PHP's `=>`.
const SEPARATOR = "\\s{0,16}(?:=>|[:：=])\\s{0,16}";
// The mask as a pattern: a value masked already is never read as a list.
const MASKED = MASK.replace(/[[\]]/g, "\\$&");

const PRIVATE_KEY_BLOCK =
  /(-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----)[\s\S]*?(-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g;
const SECRET_QUOTED_PAIR = new RegExp(`((?:${QUOTED_KEY})${SEPARATOR})(${QUOTED_VALUE})`, "gi");
// A key right after the quote its value would open sits inside a quoted string
// (`rg 'token: ' src`): that quote closes the string and opens no value.
const SECRET_QUOTED_ASSIGN = QUOTES.map(
  ([open, close]) =>
    new RegExp(`(?<![\\w${open}])(${KEY_NAME}${SEPARATOR})(${quotedValue(open, close)})`, "gi"),
);
// A list under a secret key: all of it, across lines, to the bracket that
// ends it (one in a quoted item does not). A list no bracket ends runs to the
// end of the text; {@link maskList} masks it to the end of its line. The
// mask, or a list of just the mask, is a value masked already. Plain text is
// read a run at a time, not a character a round: Bun's engine gives up on a
// match after some 245,000 rounds of a group, without an error, and leaves
// the text as it was. A round per quoted item puts that past 200,000 items.
const secretList = (lineEnd: string) => {
  const plain = `[^\\]${OPENING_QUOTES}${lineEnd}]*`;
  return new RegExp(
    `((?:${quotedKey(KEY_WORDS)}|(?<!\\w)${KEY_NAME})${SEPARATOR}(?!\\[?${MASKED})\\[)(?=[^\\]${lineEnd}])${plain}(?:(?:${QUOTED_ITEM})${plain})*(\\]?)`,
    "gi",
  );
};
const SECRET_LIST = secretList("");
const SECRET_LIST_ON_ITS_LINE = secretList("\\n");
// A value that opens with a quote or a bracket is the rules' above: here it
// would take a masked value's curly or full-width quotes, or a list's
// bracket, into the mask. The mask itself is this rule's, as it always was.
// `=>` is the quoted rules' too.
const SECRET_ASSIGN = new RegExp(
  `\\b(${KEY_NAME}\\s{0,16}[=:](?!>)\\s{0,16})(?=${MASKED}|(?!\\$\\(|\`)[^${OPENING_QUOTES}\\[])(?:(?:bearer|basic|digest|token)\\s{1,16})?[^\\s"',}&]+`,
  "gi",
);
// scheme://user:password@host — the authority ends at its last "@".
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/?#@:]{0,256}:)[^\s/?#]{1,512}@/gi;
// The client is a word of its own, wherever it runs (after a space, ; & | ( )
// { }, a quote, a backtick or a path's /), and the scan stops at the end of
// its command. The name as a word of another command (`pytest -k mysql
// -pno:randomly`) reads as the client too: a known over-mask, kept.
const MYSQL_CLIENT =
  "mysql(?:admin|binlog|check|dump|import|pump|sh|show|slap)?|mariadb(?:-(?:admin|backup|binlog|check|dump|import|show|slap))?";
const MYSQL_PASSWORD = new RegExp(
  `((?<![^\\s;&|(){}\`"'/])(?:${MYSQL_CLIENT})(?:\\.exe)?(?=[ \\t])[^\\n;&|]{0,256}?[ \\t]-p)('[^'\\n]*'?|"[^"\\n]*"?|[^\\s'";&|()<>]+)`,
  "g",
);
const PREFIXED_TOKEN =
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sk|pk|rk|xoxb|xoxp|xoxa|xapp|AIza|ya29|glpat)[-_][A-Za-z0-9._-]{8,}/g;
// Starts only where a run of its characters starts, so no run is read twice.
const JSON_WEB_TOKEN = /(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const AWS_ACCESS_KEY_ID = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const BEARER = /\b[Bb]earer\s{1,16}[A-Za-z0-9._~+/-]{8,}=*/g;

const maskQuoted = (_match: string, keyPart: string, value: string) =>
  `${keyPart}${value[0]}${MASK}${CLOSING[value[0]!]}`;

/**
 * A list that no bracket ends is masked to the end of its line, as an
 * unclosed quote is: an opener in a pattern or in prose must not take the
 * rest of the text with it. The rest is put back with its lists masked, each
 * within its line: none can end past it, as the rest holds no bracket that
 * ends a list.
 */
function maskList(list: string, keyPart: string, end: string): string {
  const line = end ? -1 : list.indexOf("\n", keyPart.length);
  if (line < 0) return `${keyPart}${MASK}]`;
  return `${keyPart}${MASK}]${list.slice(line).replace(SECRET_LIST_ON_ITS_LINE, maskList)}`;
}

/** Masks the credentials these fixed formats carry anywhere in `text`. */
export function redactText(text: string): string {
  let masked = text
    .replace(PRIVATE_KEY_BLOCK, (_m, begin: string, end: string) => `${begin}${MASK}${end}`)
    .replace(SECRET_QUOTED_PAIR, maskQuoted);
  for (const rule of SECRET_QUOTED_ASSIGN) masked = masked.replace(rule, maskQuoted);
  return masked
    .replace(SECRET_LIST, maskList)
    .replace(SECRET_ASSIGN, (_m, keyPart: string) => `${keyPart}${MASK}`)
    .replace(URL_PASSWORD, (_m, userPart: string) => `${userPart}${MASK}@`)
    .replace(MYSQL_PASSWORD, (_m, option: string) => `${option}${MASK}`)
    .replace(PREFIXED_TOKEN, MASK)
    .replace(JSON_WEB_TOKEN, MASK)
    .replace(AWS_ACCESS_KEY_ID, MASK)
    .replace(BEARER, `Bearer ${MASK}`);
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    return value.map((v) => redactValue(v, seen));
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = looksSecret(k) ? MASK : redactValue(v, seen);
    }
    return out;
  }
  // A secret can also ride inside a plain string value under a benign key
  // (e.g. `raw` holding a serialized JSON-RPC line). Scrub token shapes.
  if (typeof value === "string") return redactText(value);
  return value;
}

export function redactSecrets(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  return redactValue(data, new WeakSet()) as Record<string, unknown>;
}
