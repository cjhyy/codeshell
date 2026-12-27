import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { keepDamagedCopy } from "./owner-file.js";

export interface WechatCredentials {
  accountId: string;
  token: string;
  baseUrl: string;
  userId?: string;
  savedAt?: string;
}

export interface WechatAdapterState {
  cursor?: string;
  contextTokens?: Record<string, string>;
}

export interface WechatStateStore {
  load(): Promise<WechatAdapterState | undefined>;
  save(state: WechatAdapterState): Promise<void>;
}

const MAX_WECHAT_STORE_BYTES = 1024 * 1024;

/**
 * Short non-reversible identity of the bot token. Stored inside the state file
 * so a state written by one credential generation can never be silently
 * overwritten by an adapter still running with a revoked one.
 */
export function wechatCredentialFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("base64url").slice(0, 16);
}

export class WechatStateOwnershipError extends Error {
  constructor(filePath: string) {
    super(`微信状态文件属于另一个登录凭据（可能已重新扫码绑定），请重启 Gateway：${filePath}`);
    this.name = "WechatStateOwnershipError";
  }
}

export function defaultWechatDataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? homedir(), ".code-shell", "chat", "wechat");
}

export function normalizeWechatAccountId(accountId: string): string {
  const normalized = accountId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) throw new Error("微信 accountId 无效");
  return normalized;
}

export class FileWechatCredentialStore {
  constructor(readonly directory = defaultWechatDataDirectory()) {}

  /** Signed-in accounts, the latest last. Throws when their list is there but cannot be read. */
  listAccountIds(): string[] {
    return (this.readAccountList() ?? this.accountsWithCredentials()).filter(
      (item): item is string => typeof item === "string" && Boolean(item.trim()),
    );
  }

  /** The saved list, [] when there is none, or undefined when its content is damaged. */
  private readAccountList(): unknown[] | undefined {
    let value: unknown;
    try {
      value = readJson(this.accountListPath(), true);
    } catch (error) {
      if ((error as Error).cause instanceof SyntaxError) return undefined;
      throw error;
    }
    if (value === undefined) return [];
    return Array.isArray(value) ? value : undefined;
  }

  /** What the list held: every account that has a credential file, the latest sign-in last. */
  private accountsWithCredentials(): string[] {
    const directory = join(this.directory, "accounts");
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json") && !name.endsWith(".state.json"))
      .map((name) => name.slice(0, -".json".length))
      .map((id) => ({ id, savedAt: this.load(id)?.savedAt ?? "" }))
      .sort((a, b) => (a.savedAt < b.savedAt ? -1 : a.savedAt > b.savedAt ? 1 : 0))
      .map(({ id }) => id);
  }

  listTokens(): string[] {
    return this.listAccountIds()
      .map((accountId) => this.load(accountId)?.token)
      .filter((token): token is string => Boolean(token));
  }

  load(accountId?: string): WechatCredentials | undefined {
    const selected = accountId ? normalizeWechatAccountId(accountId) : this.listAccountIds().at(-1);
    if (!selected) return undefined;
    const value = readJson(this.credentialPath(selected));
    if (!isRecord(value)) return undefined;
    const token = readString(value.token);
    const storedAccountId = readString(value.accountId) ?? selected;
    const baseUrl = readString(value.baseUrl);
    if (!token || !baseUrl) return undefined;
    return {
      accountId: storedAccountId,
      token,
      baseUrl,
      userId: readString(value.userId),
      savedAt: readString(value.savedAt),
    };
  }

  save(credentials: WechatCredentials): WechatCredentials {
    const normalizedId = normalizeWechatAccountId(credentials.accountId);
    const value: WechatCredentials = {
      ...credentials,
      accountId: normalizedId,
      savedAt: new Date().toISOString(),
    };
    const listed = this.readAccountList();
    const others = (listed ?? this.accountsWithCredentials()).filter((id) => id !== normalizedId);
    writeOwnerOnlyJson(this.credentialPath(normalizedId), value);
    if (!listed) keepDamagedCopy(this.accountListPath());
    writeOwnerOnlyJson(this.accountListPath(), [...others, normalizedId]);
    return value;
  }

  stateStore(accountId: string, credentialFingerprint?: string): FileWechatStateStore {
    return new FileWechatStateStore(this.statePath(accountId), credentialFingerprint);
  }

  private accountListPath(): string {
    return join(this.directory, "accounts.json");
  }

  credentialPath(accountId: string): string {
    return join(this.directory, "accounts", `${normalizeWechatAccountId(accountId)}.json`);
  }

  statePath(accountId: string): string {
    return join(this.directory, "accounts", `${normalizeWechatAccountId(accountId)}.state.json`);
  }
}

export class FileWechatStateStore implements WechatStateStore {
  constructor(
    readonly filePath: string,
    /** Binds this store to one credential generation; omitted disables the check. */
    readonly credentialFingerprint?: string,
  ) {}

  async load(): Promise<WechatAdapterState | undefined> {
    const value = readJson(this.filePath, true);
    this.assertOwnership(value);
    const parsed = parseWechatAdapterState(value);
    if (value !== undefined && !parsed) {
      throw new Error(`微信状态文件格式无效：${this.filePath}`);
    }
    return parsed;
  }

  async save(state: WechatAdapterState): Promise<void> {
    // Cheap ownership probe before every write. A file stamped by another
    // credential (fresh QR rebind) must never be overwritten by a stale
    // adapter, while a legacy file without a fingerprint is adopted by the
    // first stamped writer. A check-then-write race with a concurrent rebind
    // is still possible, but the exposure shrinks from "every future persist"
    // to at most the single write already in flight during the rebind.
    this.assertOwnership(readJson(this.filePath));
    this.write(state);
  }

  /**
   * Claim the state file for this credential unconditionally. Only the QR
   * login flow may use it: an explicit successful login is the one boundary
   * where replacing another generation's state is intentional.
   */
  async reset(state: WechatAdapterState): Promise<void> {
    this.write(state);
  }

  private write(state: WechatAdapterState): void {
    writeOwnerOnlyJson(
      this.filePath,
      this.credentialFingerprint
        ? { ...state, credentialFingerprint: this.credentialFingerprint }
        : state,
    );
  }

  private assertOwnership(value: unknown): void {
    if (!this.credentialFingerprint) return;
    const existing = isRecord(value) ? readString(value.credentialFingerprint) : undefined;
    if (existing && existing !== this.credentialFingerprint) {
      throw new WechatStateOwnershipError(this.filePath);
    }
  }
}

/**
 * Synchronous readiness probe for hosts that expose proactive destinations in
 * a status/catalog call. It deliberately shares the exact parser used by the
 * adapter instead of letting each host reinterpret the state-file schema.
 */
export function hasWechatStoredContextToken(filePath: string, target: string): boolean {
  if (!target.trim()) return false;
  const state = parseWechatAdapterState(readJson(filePath));
  const token = state?.contextTokens?.[target];
  return typeof token === "string" && Boolean(token.trim());
}

function writeOwnerOnlyJson(filePath: string, value: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirInfo = lstatSync(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`微信凭据或状态目录不是普通目录：${dir}`);
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best effort on platforms without POSIX modes.
  }
  const body = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > MAX_WECHAT_STORE_BYTES) {
    throw new Error("微信凭据或状态文件超过大小限制");
  }
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, body, { mode: 0o600, flag: "wx" });
    renameSync(temporary, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Preserve the original write/rename error.
    }
    throw error;
  }
}

function readJson(filePath: string, strict = false): unknown {
  let handle: number | undefined;
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`微信凭据或状态文件不是普通文件：${filePath}`);
    }
    if (info.size > MAX_WECHAT_STORE_BYTES) {
      throw new Error(`微信凭据或状态文件超过大小限制：${filePath}`);
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error(`微信凭据或状态文件权限必须为 0600：${filePath}`);
    }
    const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
    handle = openSync(filePath, constants.O_RDONLY | noFollow);
    const openedInfo = fstatSync(handle);
    if (!openedInfo.isFile() || openedInfo.size > MAX_WECHAT_STORE_BYTES) {
      throw new Error(`微信凭据或状态文件无效：${filePath}`);
    }
    if (process.platform !== "win32" && (openedInfo.mode & 0o077) !== 0) {
      throw new Error(`微信凭据或状态文件权限必须为 0600：${filePath}`);
    }
    const raw = readFileSync(handle, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_WECHAT_STORE_BYTES) {
      throw new Error(`微信凭据或状态文件超过大小限制：${filePath}`);
    }
    return JSON.parse(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (strict) {
      const detail = error instanceof Error ? `：${error.message}` : "";
      throw new Error(`无法安全读取微信状态文件：${filePath}${detail}`, {
        cause: error,
      });
    }
    return undefined;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

function parseWechatAdapterState(value: unknown): WechatAdapterState | undefined {
  if (!isRecord(value)) return undefined;
  const contextTokens = isRecord(value.contextTokens)
    ? Object.fromEntries(
        Object.entries(value.contextTokens).filter(
          (entry): entry is [string, string] =>
            Boolean(entry[0].trim()) && typeof entry[1] === "string" && Boolean(entry[1].trim()),
        ),
      )
    : undefined;
  return {
    cursor: readString(value.cursor),
    ...(contextTokens ? { contextTokens } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
