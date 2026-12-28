import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const DEFAULT_MAX_ATTEMPTS = 5;
/** Malformed submissions allowed per `maxAttempts` before throttling kicks in. */
const MALFORMED_ATTEMPT_MULTIPLIER = 20;
const DEFAULT_LOCKOUT_MS = 60_000;
const DEFAULT_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE_NAME = "cs_access";
const SCRYPT_KEYLEN = 32;
export const MIN_ACCESS_PASSCODE_LENGTH = 4;
export const MAX_ACCESS_PASSCODE_LENGTH = 256;
const MAX_REMEMBER_TOKEN_LENGTH = 128;
/** Marks which gate decision produced a response: "granted", "denied" or
 *  "unconfigured". The challenge page reports a passcode outcome only from this
 *  marker, never from a status a tunnel edge or proxy could also produce. */
const ACCESS_OUTCOME_HEADER = "X-CodeShell-Access";
const MAX_ACCESS_RECORD_BYTES = 4 * 1024;

/** On-disk shape. We persist a scrypt hash + salt (never the plaintext) and a
 *  rotating `secret` used to sign remember-tokens — rotating it on every `set`
 *  invalidates all previously-issued tokens (spec: changing passcode forces
 *  re-entry on every device). */
interface AccessRecord {
  hash: string;
  salt: string;
  secret: string;
}

/** Minimal structural views of node:http req/res so `gate` is unit-testable
 *  without a real server. */
interface GateRequest {
  url?: string;
  headers: { cookie?: string | undefined; [k: string]: string | string[] | undefined };
}
interface GateResponse {
  statusCode?: number;
  writeHead(code: number, headers?: Record<string, string>): unknown;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

export interface AccessPasscodeOptions {
  /** `<userData>/mobile-remote/access.json`. */
  filePath: string;
  /** Injectable clock for deterministic rate-limit tests. */
  now?: () => number;
  maxAttempts?: number;
  lockoutMs?: number;
  /** Remember-token validity window (default 30 days). Also drives the cookie
   *  Max-Age so the browser drops the cookie when the server would reject it. */
  tokenMaxAgeMs?: number;
}

/**
 * The public-tunnel access gate. A single shared passcode (set by the desktop
 * user) guards the tunnel; a phone that enters it correctly receives a signed
 * "remember" token stored in a cookie so it is not re-challenged. Security
 * properties this unit guarantees:
 *  - the passcode is only ever stored as a salted scrypt hash (no plaintext);
 *  - remember-tokens are HMACs over a per-passcode secret, so rotating the
 *    passcode invalidates every outstanding token;
 *  - brute-force is rate-limited: N consecutive wrong attempts lock the gate
 *    for a window, during which even the correct passcode is refused.
 * The trusted-device + pairing layers still sit behind this (defense in depth).
 */
export class AccessPasscode {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly lockoutMs: number;
  private readonly tokenMaxAgeMs: number;
  private failures = 0;
  private malformed = 0;
  private lockedUntil = 0;

  constructor(opts: AccessPasscodeOptions) {
    if (!opts || typeof opts.filePath !== "string" || !opts.filePath) {
      throw new Error("Access passcode filePath is required");
    }
    assertPositiveSafeInteger("maxAttempts", opts.maxAttempts);
    assertPositiveSafeInteger("lockoutMs", opts.lockoutMs);
    assertPositiveSafeInteger("tokenMaxAgeMs", opts.tokenMaxAgeMs);
    this.filePath = opts.filePath;
    this.now = opts.now ?? Date.now;
    this.maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.lockoutMs = opts.lockoutMs ?? DEFAULT_LOCKOUT_MS;
    this.tokenMaxAgeMs = opts.tokenMaxAgeMs ?? DEFAULT_TOKEN_MAX_AGE_MS;
  }

  isSet(): boolean {
    return this.read() !== undefined;
  }

  /**
   * Whether one was ever saved. Throws when it is there but cannot be used, which is
   * not a no: a new passcode would lock out everybody who has the old one.
   */
  wasSaved(): boolean {
    return this.load() !== undefined;
  }

  /**
   * After a successful gate, retain its passcode generation for derived grants.
   * Rechecks never retain/retry the plaintext or spend the verification budget.
   */
  captureValidity(): () => boolean {
    const secret = this.read()?.secret;
    return () => secret !== undefined && this.read()?.secret === secret;
  }

  /** Set (or rotate) the passcode. Rotating `secret` invalidates old tokens. */
  set(passcode: string): void {
    if (!isValidPasscode(passcode)) {
      throw new Error(
        `Access passcode must be ${MIN_ACCESS_PASSCODE_LENGTH}-${MAX_ACCESS_PASSCODE_LENGTH} characters`,
      );
    }
    const salt = randomBytes(16).toString("hex");
    const hash = this.hashPasscode(passcode, salt);
    const secret = randomBytes(32).toString("hex");
    this.write({ hash, salt, secret });
    this.failures = 0;
    this.lockedUntil = 0;
  }

  /**
   * Verify a passcode. On success returns a fresh remember-token and resets the
   * failure counter; on failure (or while rate-limited) returns null and counts
   * a failure. While locked out, even a correct passcode returns null.
   */
  verify(passcode: string): string | null {
    const record = this.read();
    if (!record) return null;
    if (this.isLocked()) return null;
    // Malformed input is rejected before the expensive hash, but it must NOT
    // spend the credential-guessing budget. A value outside the length bounds
    // is not a candidate passcode — no 4..256 check can be "guessed" by a
    // 1-character string — so counting it deterred no attack while handing an
    // unauthenticated caller a free lockout: five `?passcode=1` requests locked
    // the legitimate owner out for the whole window, repeatable indefinitely.
    // It still costs an attempt against a much larger malformed-input budget,
    // so a script hammering junk is not free either.
    if (!isValidPasscode(passcode)) {
      this.recordMalformed();
      return null;
    }

    const candidate = this.hashPasscode(passcode, record.salt);
    if (!safeEqualHex(candidate, record.hash)) {
      this.recordFailure();
      return null;
    }
    this.failures = 0;
    this.lockedUntil = 0;
    return this.issueToken(record);
  }

  /** Validate a remember-token: HMAC signature must match AND be over the
   *  current secret (so it dies when the passcode is rotated), AND the signed
   *  issue timestamp must be within the validity window (so a stolen/synced
   *  cookie cannot grant access indefinitely). */
  verifyToken(token: string): boolean {
    if (
      typeof token !== "string" ||
      token.length === 0 ||
      token.length > MAX_REMEMBER_TOKEN_LENGTH
    ) {
      return false;
    }
    const record = this.read();
    if (!record) return false;
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return false;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = this.sign(payload, record.secret);
    if (!safeEqualHex(sig, expected)) return false;
    // The timestamp is covered by the HMAC, so it is trustworthy once the
    // signature checks out.
    const issuedAt = Number(payload.slice(payload.indexOf(".") + 1));
    if (!Number.isFinite(issuedAt)) return false;
    const age = this.now() - issuedAt;
    return age >= 0 && age <= this.tokenMaxAgeMs;
  }

  /**
   * HTTP gate. Returns true (allow) when the request carries a valid remember
   * token (cookie) or the correct passcode (query/header); on a fresh correct
   * passcode it also sets the remember cookie so the phone is not re-challenged.
   * Returns false after writing either a redirect or a 401 challenge — the
   * caller must stop in both cases.
   */
  gate(req: GateRequest, res: GateResponse): boolean {
    if (!this.isSet()) {
      // No passcode configured → tunnel must not be reachable. Refuse.
      res.writeHead(403, {
        "content-type": "text/plain; charset=utf-8",
        [ACCESS_OUTCOME_HEADER]: "unconfigured",
      });
      res.end("access passcode not configured");
      return false;
    }

    const cookieToken = readCookie(req.headers.cookie, COOKIE_NAME);
    if (cookieToken && this.verifyToken(cookieToken)) {
      res.setHeader(ACCESS_OUTCOME_HEADER, "granted");
      return true;
    }

    const supplied = readPasscodeParam(req);
    let wrongAttempt = false;
    if (supplied) {
      const token = this.verify(supplied);
      if (token) {
        res.setHeader(
          "Set-Cookie",
          // SameSite=Lax (not Strict): the phone arrives via a QR-scan-launched
          // top-level navigation into trycloudflare.com, which Strict treats as
          // cross-site and refuses to send the cookie on — re-challenging the
          // user every visit. Lax sends it on top-level navigations. Secure
          // because the tunnel terminates TLS (always https).
          `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(this.tokenMaxAgeMs / 1000)}`,
        );
        res.setHeader(ACCESS_OUTCOME_HEADER, "granted");
        const cleanLocation = acceptsHtml(req) ? locationWithoutPasscode(req.url) : undefined;
        if (cleanLocation) {
          // The HTML challenge has a no-query JavaScript path below, but keep a
          // server-side redirect as a no-JS fallback. Never render the app while
          // the plaintext passcode is still visible in the navigation URL.
          res.writeHead(303, {
            Location: cleanLocation,
            "Cache-Control": "no-store",
          });
          res.end();
          return false;
        }
        // Non-HTML/no-JS callers still use the historical GET fallback, so the
        // passcode may appear in reverse-proxy access logs. Browser clients use
        // the header-based fetch in challengePage and are redirected to a clean
        // URL; deployments should redact the `passcode` query parameter in logs.
        return true;
      }
      wrongAttempt = true;
    }

    // A browser navigating to a page needs a form to type the passcode into —
    // a bare text/plain 401 was a dead end (the user saw the error with no way
    // to enter the passcode). Non-navigation requests (WS upgrade, fetch) keep
    // the lightweight text 401.
    if (acceptsHtml(req)) {
      res.writeHead(401, {
        "content-type": "text/html; charset=utf-8",
        [ACCESS_OUTCOME_HEADER]: "denied",
      });
      res.end(challengePage(req.url, wrongAttempt, this.isLocked()));
      return false;
    }

    res.writeHead(401, {
      "content-type": "text/plain; charset=utf-8",
      [ACCESS_OUTCOME_HEADER]: "denied",
    });
    res.end("访问口令无效或缺失");
    return false;
  }

  /** True if a WS upgrade carrying these headers/url is allowed (no body to
   *  write). Used by the WS gate which cannot send a challenge page. */
  allows(req: GateRequest): boolean {
    if (!this.isSet()) return false;
    const cookieToken = readCookie(req.headers.cookie, COOKIE_NAME);
    if (cookieToken && this.verifyToken(cookieToken)) return true;
    const supplied = readPasscodeParam(req);
    if (supplied) return this.verify(supplied) !== null;
    return false;
  }

  private isLocked(): boolean {
    if (this.lockedUntil === 0) return false;
    if (this.now() >= this.lockedUntil) {
      this.lockedUntil = 0;
      this.failures = 0;
      return false;
    }
    return true;
  }

  private recordFailure(): void {
    this.failures++;
    if (this.failures >= this.maxAttempts) {
      this.lockedUntil = this.now() + this.lockoutMs;
    }
  }

  /**
   * Count a request whose passcode could not even be a passcode.
   *
   * Kept separate from `recordFailure` so junk traffic cannot spend the
   * credential-guessing budget and lock out the owner. The budget is a large
   * multiple of `maxAttempts`: a determined flood is still throttled, but the
   * handful of malformed submissions a real client produces never is.
   */
  private recordMalformed(): void {
    this.malformed++;
    if (this.malformed >= this.maxAttempts * MALFORMED_ATTEMPT_MULTIPLIER) {
      this.malformed = 0;
      this.lockedUntil = this.now() + this.lockoutMs;
    }
  }

  private issueToken(record: AccessRecord): string {
    const payload = `${randomBytes(12).toString("hex")}.${this.now()}`;
    const sig = this.sign(payload, record.secret);
    return `${payload}.${sig}`;
  }

  private sign(payload: string, secret: string): string {
    return createHmac("sha256", secret).update(payload).digest("hex");
  }

  private hashPasscode(passcode: string, salt: string): string {
    return scryptSync(passcode, salt, SCRYPT_KEYLEN).toString("hex");
  }

  private read(): AccessRecord | undefined {
    try {
      return this.load();
    } catch {
      return undefined;
    }
  }

  private load(): AccessRecord | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(this.filePath, "r");
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_ACCESS_RECORD_BYTES) throw new Error("Not a record");
      const buffer = Buffer.allocUnsafe(MAX_ACCESS_RECORD_BYTES + 1);
      let total = 0;
      while (total < buffer.byteLength) {
        const count = readSync(fd, buffer, total, buffer.byteLength - total, total);
        if (count === 0) break;
        total += count;
      }
      if (total > MAX_ACCESS_RECORD_BYTES) throw new Error("Not a record");
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.subarray(0, total).toString("utf8"));
      } catch {
        // The parser may include the signing secret in its message.
        throw new Error("Not a record");
      }
      if (!isAccessRecord(parsed)) throw new Error("Not a record");
      return parsed;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return undefined;
      throw new Error(
        `The saved access passcode ${code ? `cannot be read (${code})` : "is damaged"}. ` +
          `Restore ${this.filePath}, or set a new passcode.`,
        { cause: error },
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private write(record: AccessRecord): void {
    const parent = dirname(this.filePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    try {
      chmodSync(parent, 0o700);
    } catch {
      // Best effort on platforms/filesystems without POSIX permissions.
    }

    // access.json contains the HMAC signing secret. A direct overwrite can
    // truncate the only valid record if the process crashes mid-write, and the
    // default umask can make a newly-created file group/world-readable.
    const tempPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(tempPath, JSON.stringify(record, null, 2), {
        encoding: "utf-8",
        flag: "wx",
        mode: 0o600,
      });
      renameSync(tempPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Best effort on platforms/filesystems without POSIX permissions.
      }
    } finally {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Never hide the original write/rename error with cleanup failure.
      }
    }
  }
}

function isAccessRecord(value: unknown): value is AccessRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.hash === "string" &&
    /^[0-9a-f]{64}$/i.test(record.hash) &&
    typeof record.salt === "string" &&
    /^[0-9a-f]{32}$/i.test(record.salt) &&
    typeof record.secret === "string" &&
    /^[0-9a-f]{64}$/i.test(record.secret)
  );
}

function isValidPasscode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= MIN_ACCESS_PASSCODE_LENGTH &&
    value.length <= MAX_ACCESS_PASSCODE_LENGTH
  );
}

function assertPositiveSafeInteger(name: string, value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
}

function readCookie(cookieHeader: string | string[] | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const header = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq) === name) {
      const raw = part.slice(eq + 1);
      // The Cookie header is attacker-controlled on the mobile-remote boundary.
      // decodeURIComponent THROWS URIError on a malformed %-sequence (e.g.
      // `cs_access=%ZZ`); unguarded it escapes gate() and crashes the request
      // handler (DoS). Fall back to the raw value like browsers do for bad cookies.
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

function readPasscodeParam(req: GateRequest): string | undefined {
  // Header takes precedence (used by the WS/fetch path), then ?passcode= query.
  // Node represents duplicate headers as string[]; handle that like readCookie
  // does (take the first value) instead of silently falling through to query.
  const rawHeader = req.headers["x-access-passcode"];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof headerVal === "string" && headerVal) return headerVal;
  if (!req.url) return undefined;
  const qIdx = req.url.indexOf("?");
  if (qIdx < 0) return undefined;
  const params = new URLSearchParams(req.url.slice(qIdx + 1));
  return params.get("passcode") ?? undefined;
}

function acceptsHtml(req: GateRequest): boolean {
  const accept = req.headers.accept;
  const value = Array.isArray(accept) ? accept.join(",") : accept;
  return typeof value === "string" && value.includes("text/html");
}

/**
 * The request path as a same-origin reference. A raw path such as
 * `//evil.example/x` or `/\\evil.example` is a scheme-relative URL to a
 * browser, so a redirect or form action built from it would leave this host.
 */
function sameOriginPath(path: string): string {
  // Assign only the path component. The URL serializer handles Unicode and
  // dot segments. A normalized path must still be local when used by itself
  // in a Location header, a form action or location.replace().
  const target = new URL("https://localhost/");
  target.pathname = path;
  const local = target.pathname;
  return local.startsWith("//") ? "/" : local;
}

function locationWithoutPasscode(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const qIdx = url.indexOf("?");
  if (qIdx < 0) return undefined;
  const path = sameOriginPath(url.slice(0, qIdx));
  const params = new URLSearchParams(url.slice(qIdx + 1));
  if (!params.has("passcode")) return undefined;
  params.delete("passcode");
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The passcode challenge page. Submits via GET back to the SAME path so any
 * existing query (notably `?pairing=<token>`) is preserved — the form re-adds
 * `passcode`, and on success gate() sets the remember cookie and the next load
 * serves the real /mobile page with the pairing token intact.
 */
function challengePage(url: string | undefined, wrong: boolean, locked: boolean): string {
  // Carry forward existing params except a stale passcode.
  const qIdx = (url ?? "").indexOf("?");
  const path = sameOriginPath(qIdx >= 0 ? url!.slice(0, qIdx) : (url ?? "/mobile"));
  const params = new URLSearchParams(qIdx >= 0 ? url!.slice(qIdx + 1) : "");
  params.delete("passcode");
  const hidden = [...params.entries()]
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("");
  const note = locked
    ? "尝试过多,已临时锁定,请稍后再试。"
    : wrong
      ? "口令不正确,请重试。"
      : "请输入访问口令以继续。";
  const cleanLocation = JSON.stringify(path + (params.size ? `?${params.toString()}` : ""))
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>访问口令</title>
<style>
  :root{color-scheme:light dark}
  body{font-family:-apple-system,system-ui,sans-serif;margin:0;min-height:100vh;
    display:flex;align-items:center;justify-content:center;background:#0b0b0c;color:#e7e7e9}
  .card{width:min(92vw,360px);padding:28px 24px;border-radius:16px;background:#19191c;
    box-shadow:0 8px 40px rgba(0,0,0,.4)}
  h1{font-size:18px;margin:0 0 6px}
  p{font-size:13px;color:#a1a1aa;margin:0 0 18px}
  p.err{color:#f87171}
  input[type=password]{width:100%;box-sizing:border-box;padding:12px 14px;font-size:16px;
    border-radius:10px;border:1px solid #333;background:#0f0f11;color:#fff;margin-bottom:14px}
  button{width:100%;padding:12px;font-size:15px;border:0;border-radius:10px;
    background:#3b82f6;color:#fff;font-weight:600}
  button:disabled{opacity:.5}
</style></head>
<body><form class="card" method="GET" action="${escapeHtml(path)}">
  <h1>手机遥控</h1>
  <p class="${wrong || locked ? "err" : ""}">${note}</p>
  ${hidden}
  <input id="passcode" type="password" name="passcode" placeholder="访问口令" minlength="${MIN_ACCESS_PASSCODE_LENGTH}" maxlength="${MAX_ACCESS_PASSCODE_LENGTH}" autofocus required ${locked ? "disabled" : ""}>
  <button type="submit" ${locked ? "disabled" : ""}>进入</button>
</form>
<script>
  const form = document.querySelector("form");
  const input = document.querySelector("#passcode");
  const note = document.querySelector("p");
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = input?.value ?? "";
    if (!value) return;
    try {
      // Request the page as the following navigation will (HTML), so SPA
      // routes resolve the same way. A passcode outcome is reported only from
      // the gate's own marker: a tunnel edge or proxy can answer 4xx/5xx
      // without the request ever reaching the gate.
      const response = await fetch(window.location.href, {
        headers: { "X-Access-Passcode": value, Accept: "text/html" },
        credentials: "same-origin",
      });
      if (response.ok) {
        window.location.replace(${cleanLocation});
        return;
      }
      const access = response.headers.get("${ACCESS_OUTCOME_HEADER}");
      const status = "（HTTP " + response.status + "）";
      if (access === "denied") {
        if (note) note.textContent = "口令不正确或尝试过多，请稍后重试。";
        if (input) input.value = "";
      } else if (note) {
        note.textContent =
          access === "granted"
            ? "访问验证已通过，但页面加载失败" + status + "，请稍后重试或检查桌面端。"
            : access === "unconfigured"
              ? "远程访问未就绪" + status + "，请在桌面端检查手机遥控设置。"
              : "请求未完成" + status + "，口令尚未得到验证，请稍后重试。";
      }
      if (note) note.className = "err";
    } catch {
      if (note) note.textContent = "连接失败，请重试。";
      if (note) note.className = "err";
    }
  });
</script></body></html>`;
}

/** Constant-time hex comparison that tolerates length mismatch. */
function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}
