import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import {
  credentialAllowsEnvExposure,
  credentialSecretHint,
  isCredentialSecretAvailable,
  type Credential,
  type CredentialStoreFile,
} from "./types.js";
import { type EncryptionCipher, getDefaultCredentialCipher } from "./cipher.js";
import { logger } from "../logging/logger.js";
import { summarizeOAuthCredentialSecret } from "./oauth.js";
import { isBrowserOAuthLinkCredential } from "./oauth.js";
import { summarizeCookieExpiry, type CookieExpirySummary } from "./cookie-jar.js";
import { acquireFileLock, writeFileAtomic } from "../utils/file-mutex.js";
import { ignorePrivateFiles } from "../utils/private-files.js";
import {
  runCredentialOperation,
  type CredentialFileAccess,
  type DetachedCredentialState,
} from "./async-store.js";
import { isDeepStrictEqual } from "node:util";
import {
  stageRetirement,
  adoptRetirement,
  readyRetirement,
  claimRetirement,
  finishRetirement,
  retirementCount,
  retirementId,
  type RemoteLinkRetirementClaim,
} from "./remote-link-retirement.js";

// Process-local keyed identities cannot reveal low-entropy credential values in metadata.
const approvalIdentityKey = randomBytes(32);

const MAX_CREDENTIALS = 4_096;
const MAX_CREDENTIAL_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CREDENTIAL_SECRET_BYTES = 16 * 1024 * 1024;
const MAX_CREDENTIAL_META_BYTES = 1024 * 1024;
const MAX_CREDENTIAL_ID_CHARS = 512;
const MAX_CREDENTIAL_LABEL_CHARS = 4_096;

function normalizeCredential(value: unknown, strict: boolean): Credential | undefined {
  const invalid = (message: string): undefined => {
    if (strict) throw new Error(`invalid credential: ${message}`);
    return undefined;
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("object");
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    !raw.id ||
    raw.id.length > MAX_CREDENTIAL_ID_CHARS ||
    raw.id.includes("\0")
  ) {
    return invalid("id");
  }
  if (
    raw.type !== "token" &&
    raw.type !== "link" &&
    raw.type !== "cookie" &&
    raw.type !== "oauth"
  ) {
    return invalid("type");
  }
  if (
    typeof raw.label !== "string" ||
    raw.label.length > MAX_CREDENTIAL_LABEL_CHARS ||
    raw.label.includes("\0")
  ) {
    return invalid("label");
  }
  if (
    raw.secret !== undefined &&
    (typeof raw.secret !== "string" || Buffer.byteLength(raw.secret) > MAX_CREDENTIAL_SECRET_BYTES)
  ) {
    return invalid("secret");
  }
  if (
    raw.exposeAsEnv !== undefined &&
    (typeof raw.exposeAsEnv !== "string" ||
      raw.exposeAsEnv.length > 512 ||
      raw.exposeAsEnv.includes("\0"))
  ) {
    return invalid("exposeAsEnv");
  }
  if (raw.autoUseByAI !== undefined && typeof raw.autoUseByAI !== "boolean") {
    return invalid("autoUseByAI");
  }
  if (raw.autoInjectByAI !== undefined && typeof raw.autoInjectByAI !== "boolean") {
    return invalid("autoInjectByAI");
  }

  let meta: Credential["meta"];
  if (raw.meta !== undefined) {
    if (!raw.meta || typeof raw.meta !== "object" || Array.isArray(raw.meta)) {
      return invalid("meta");
    }
    try {
      const encoded = JSON.stringify(raw.meta);
      if (Buffer.byteLength(encoded) > MAX_CREDENTIAL_META_BYTES) return invalid("meta");
      // Clone through JSON so callers cannot retain a mutable/cyclic object or
      // smuggle a surprising prototype into later credential consumers.
      meta = JSON.parse(encoded) as Credential["meta"];
    } catch {
      return invalid("meta");
    }
  }

  return {
    id: raw.id,
    type: raw.type,
    label: raw.label,
    ...(typeof raw.secret === "string" ? { secret: raw.secret } : {}),
    ...(typeof raw.exposeAsEnv === "string" ? { exposeAsEnv: raw.exposeAsEnv } : {}),
    ...(typeof raw.autoUseByAI === "boolean" ? { autoUseByAI: raw.autoUseByAI } : {}),
    ...(typeof raw.autoInjectByAI === "boolean" ? { autoInjectByAI: raw.autoInjectByAI } : {}),
    ...(meta ? { meta } : {}),
  };
}

/** 测试可经 process.env.HOME 覆盖(镜像 settings/manager.ts userHome)。 */
function userHome(): string {
  return process.env.HOME ?? homedir();
}

export type CredentialScope = "user" | "project";

export interface MaskedCredential extends Omit<Credential, "secret"> {
  hasSecret: boolean;
  /** 形如 `****abcd`,绝不含完整明文。 */
  secretHint?: string;
  oauthStatus?: import("./types.js").OAuthCredentialPublicStatus;
  cookieExpiry?: CookieExpirySummary;
}

const EMPTY: CredentialStoreFile = { version: 1, credentials: [] };

/**
 * 两层凭证库,镜像 SettingsManager 的 user(~/.code-shell)/ project(<cwd>/.code-shell)
 * 双层模型。只存 token / link;cookie 不进库(见 credentials-module 设计稿)。
 */
export class CredentialStore {
  private readonly cipher: EncryptionCipher;
  private detached?: DetachedCredentialState;

  /** Host transactions use immutable snapshots. A conflicting write replays
   * the synchronous callback, which must only read or change this store. */
  withAsyncCipher<T>(
    files: CredentialFileAccess,
    readScopes: readonly CredentialScope[],
    writeScope: CredentialScope | undefined,
    work: (store: CredentialStore) => T,
  ): Promise<T> {
    return runCredentialOperation(
      files,
      this.cipher,
      this.cwd,
      readScopes,
      writeScope,
      (cipher, state) => {
        const store = new CredentialStore(this.cwd, cipher, this.userDirOverride);
        store.detached = state;
        return work(store);
      },
    );
  }

  /**
   * @param cwd     project root for the project-scope store (undefined → user only).
   * @param cipher  secret encryption strategy. Defaults to the process-wide
   *                cipher (see setDefaultCredentialCipher) — PlaintextCipher
   *                unless the host installed one. The store always sees and
   *                returns PLAINTEXT secrets; encryption is applied only at the
   *                disk boundary (read decrypts, write encrypts).
   */
  constructor(
    private readonly cwd?: string,
    cipher?: EncryptionCipher,
    /**
     * Override the user-scope store directory (the `~/.code-shell` layer;
     * `credentials.json` lives directly inside it). Absent → today's
     * behavior: `join(userHome(), ".code-shell")` resolved per call.
     * Injection point for identity-scoped server deployments.
     */
    private readonly userDirOverride?: string,
  ) {
    this.cipher = cipher ?? getDefaultCredentialCipher();
  }

  private pathFor(scope: CredentialScope): string | undefined {
    if (scope !== "user" && scope !== "project") {
      throw new Error(`invalid credential scope: ${String(scope)}`);
    }
    if (scope === "user") {
      return join(this.userDirOverride ?? join(userHome(), ".code-shell"), "credentials.json");
    }
    if (!this.cwd) return undefined;
    return join(this.cwd, ".code-shell", "credentials.json");
  }

  /** Opaque identity for an existing persistent record, shared by Store instances. */
  recordIdentity(scope: CredentialScope, id: string): string {
    const path = this.pathFor(scope);
    if (!path) throw new Error("credential store scope is unavailable");
    return createHash("sha256")
      .update(realpathSync(path))
      .update("\0")
      .update(scope)
      .update("\0")
      .update(id)
      .digest("hex");
  }

  /** Bind approval to the actual store layer and exact record, without exposing a secret hash. */
  approvalIdentity(source: CredentialScope, credential: Credential): string {
    return createHmac("sha256", approvalIdentityKey)
      .update(this.recordIdentity(source, credential.id))
      .update("\0")
      .update(JSON.stringify(credential))
      .digest("hex");
  }

  /** Resolve once so callers can check approval and consume the same record. */
  resolveForApproval(
    id: string,
    scope: "full" | "project" = "full",
  ): { credential: Credential; approvalIdentity: string; hidesUserEntry?: true } | undefined {
    const record = this.listWithSources(scope).credentials.find(
      ({ credential }) => credential.id === id,
    );
    if (!record) return undefined;
    const { source, ...found } = record;
    return { ...found, approvalIdentity: this.approvalIdentity(source, found.credential) };
  }

  /**
   * Decrypt a stored secret to plaintext. A value this cipher can't decrypt
   * (foreign ciphertext, or legacy plaintext under an encrypting cipher that
   * rejects it) is left as-is rather than crashing the whole store — the worst
   * case is one unusable credential, not an empty list. Re-encryption happens
   * lazily on the next save() of that credential.
   */
  private decryptSecret(stored: string): string {
    try {
      if (this.cipher.canDecrypt && !this.cipher.canDecrypt(stored)) return stored;
      return this.cipher.decrypt(stored);
    } catch (err) {
      logger.warn("credentials.decrypt_fail", { error: (err as Error).message });
      return stored;
    }
  }

  private read(scope: CredentialScope): CredentialStoreFile {
    return this.readGuarded(scope).file;
  }

  /**
   * Read the store, reporting whether the on-disk state was fully understood.
   *
   * `readable: false` means "there is a file here but this build could not
   * parse it" — NOT "there are no credentials". The distinction matters because
   * mutate() commits whatever this returns: treating an unreadable file as an
   * empty list turns any later save() into a wipe of every stored credential.
   *
   * `unknown` carries entries this build's schema rejects (for example a
   * credential type added by a newer version). They are kept verbatim so a
   * round-trip through an older build preserves rather than deletes them.
   */
  private decodeFile(raw: Partial<CredentialStoreFile>) {
    const values = Array.isArray(raw.credentials) ? raw.credentials.slice(0, MAX_CREDENTIALS) : [];
    const creds: Credential[] = [];
    const unknown: unknown[] = [];
    // Decrypt secrets at the disk boundary so all callers see plaintext.
    for (const value of values) {
      const c = normalizeCredential(value, false);
      if (!c) {
        unknown.push(value);
        continue;
      }
      if (typeof c.secret === "string" && c.secret.length > 0) {
        c.secret = this.decryptSecret(c.secret);
      }
      creds.push(c);
    }
    return { file: { version: 1 as const, credentials: creds }, readable: true, unknown };
  }

  private readGuarded(scope: CredentialScope): {
    file: CredentialStoreFile;
    readable: boolean;
    unknown: unknown[];
  } {
    const empty = { ...EMPTY, credentials: [] };
    if (this.detached) return this.decodeFile(this.detached.files[scope] ?? empty);
    const p = this.pathFor(scope);
    if (!p) return { file: empty, readable: true, unknown: [] };
    let descriptor: number | undefined;
    try {
      const parent = lstatSync(dirname(p));
      if (parent.isSymbolicLink() || !parent.isDirectory()) {
        logger.warn("credentials.invalid_parent", { path: p });
        return { file: empty, readable: false, unknown: [] };
      }
      const metadata = lstatSync(p);
      if (
        metadata.isSymbolicLink() ||
        !metadata.isFile() ||
        metadata.size > MAX_CREDENTIAL_FILE_BYTES
      ) {
        logger.warn("credentials.file_too_large", { path: p });
        return { file: empty, readable: false, unknown: [] };
      }
      descriptor = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = fstatSync(descriptor);
      if (!opened.isFile() || opened.size > MAX_CREDENTIAL_FILE_BYTES) {
        return { file: empty, readable: false, unknown: [] };
      }
      const raw = JSON.parse(readFileSync(descriptor, "utf8")) as Partial<CredentialStoreFile>;
      return this.decodeFile(raw);
    } catch (error) {
      // A missing file is genuinely empty; anything else (torn JSON, EACCES)
      // is unreadable and must not be committed over.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { file: empty, readable: true, unknown: [] };
      }
      logger.warn("credentials.unreadable", { path: p, error: (error as Error).message });
      return { file: empty, readable: false, unknown: [] };
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  private write(
    scope: CredentialScope,
    file: CredentialStoreFile,
    /** Entries this build's schema rejected; re-emitted verbatim so an older
     *  build cannot delete a newer build's credential types. */
    preserved: readonly unknown[] = [],
  ): void {
    const p = this.pathFor(scope);
    if (!p) return;
    // Encrypt available plaintext at the disk boundary. A secret read() could
    // not decrypt is retained as enc:*; preserve those bytes so changing a
    // different record cannot wrap and damage the unavailable credential.
    const onDisk: CredentialStoreFile = {
      version: file.version,
      credentials: [
        ...file.credentials.map((c) =>
          isCredentialSecretAvailable(c.secret)
            ? { ...c, secret: this.cipher.encrypt(c.secret) }
            : c,
        ),
        ...(preserved as Credential[]),
      ],
    };
    if (this.detached) {
      if (this.detached.writeScope !== scope)
        throw new Error("Credential transaction scope mismatch");
      this.detached.next = onDisk;
      return;
    }
    const encoded = JSON.stringify(onDisk, null, 2);
    if (Buffer.byteLength(encoded) > MAX_CREDENTIAL_FILE_BYTES) {
      throw new Error("credential store exceeds the maximum file size");
    }
    const parentPath = dirname(p);
    mkdirSync(parentPath, { recursive: true, mode: 0o700 });
    const parent = lstatSync(parentPath);
    if (parent.isSymbolicLink() || !parent.isDirectory()) {
      throw new Error("credential store parent must be a real directory");
    }
    try {
      const target = lstatSync(p);
      if (target.isSymbolicLink() || !target.isFile()) {
        throw new Error("credential store target must be a regular file");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (scope === "project") ignorePrivateFiles(parentPath);
    writeFileAtomic(p, encoded, 0o600);
  }

  private mutate(
    scope: CredentialScope,
    change: (file: CredentialStoreFile, preserved: unknown[]) => boolean,
  ): void {
    if (this.detached) {
      if (this.detached.writeScope !== scope || this.detached.next)
        throw new Error("A credential transaction can commit one scope mutation");
      const { file, unknown } = this.readGuarded(scope);
      if (change(file, unknown)) {
        if (file.credentials.length + unknown.length > MAX_CREDENTIALS)
          throw new Error("credential store has reached its maximum entry count");
        this.write(scope, file, unknown);
      }
      return;
    }
    const p = this.pathFor(scope);
    if (!p) return;
    const parent = dirname(p);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const parentInfo = lstatSync(parent);
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new Error("credential store parent must be a real directory");
    }
    const release = acquireFileLock(p);
    try {
      // Reload only after acquiring the cross-process lock; otherwise two app
      // instances can each write back a stale snapshot and silently lose one.
      const { file, readable, unknown } = this.readGuarded(scope);
      // Refuse to commit over state we could not parse. Writing here would
      // replace every existing credential with whatever this mutation adds.
      if (!readable) {
        throw new Error(
          "refusing to modify an unreadable credential store; " +
            "move the corrupt file aside to start a new one",
        );
      }
      if (change(file, unknown)) {
        if (file.credentials.length + unknown.length > MAX_CREDENTIALS)
          throw new Error("credential store has reached its maximum entry count");
        this.write(scope, file, unknown);
      }
    } finally {
      release();
    }
  }

  /** Upsert by id within a scope. */
  save(scope: CredentialScope, cred: Credential): void {
    const normalized = normalizeCredential(cred, true)!;
    const safeCredential = credentialAllowsEnvExposure(normalized.type)
      ? normalized
      : { ...normalized, exposeAsEnv: undefined };
    this.mutate(scope, (file) => {
      const idx = file.credentials.findIndex((c) => c.id === safeCredential.id);
      if (idx >= 0) file.credentials[idx] = safeCredential;
      else {
        if (file.credentials.length >= MAX_CREDENTIALS) {
          throw new Error("credential store has reached its maximum entry count");
        }
        file.credentials.push(safeCredential);
      }
      return true;
    });
  }

  /** Atomically create, replace or remove the exact record a host previously reviewed. */
  compareAndSwap(
    scope: CredentialScope,
    id: string,
    expected: Credential | null,
    next: Credential | null,
    remoteRetirement?: { retireExpected: boolean; adopt?: string; now: number },
  ): boolean {
    if (typeof id !== "string" || !id || id.length > MAX_CREDENTIAL_ID_CHARS || id.includes("\0")) {
      throw new Error("invalid credential id");
    }
    if ((expected && expected.id !== id) || (next && next.id !== id)) {
      throw new Error("credential comparison cannot change id");
    }
    const reviewed = expected ? normalizeCredential(expected, true)! : null;
    const replacement = next ? normalizeCredential(next, true)! : null;
    let matched = false;
    this.mutate(scope, (file, preserved) => {
      const index = file.credentials.findIndex((credential) => credential.id === id);
      const current = index < 0 ? null : normalizeCredential(file.credentials[index], true)!;
      if (!isDeepStrictEqual(current, reviewed)) return false;
      if (remoteRetirement) {
        if (scope !== "user") throw new Error("remote retirement requires the user store");
        if (remoteRetirement.adopt) {
          if (!replacement || retirementId(replacement) !== remoteRetirement.adopt)
            throw new Error("retirement adoption must match the saved grant");
          adoptRetirement(preserved, remoteRetirement.adopt);
        }
        if (remoteRetirement.retireExpected && current)
          stageRetirement(preserved, current, this.cipher, remoteRetirement.now);
      }
      matched = true;
      if (!replacement) {
        if (index < 0) return false;
        file.credentials.splice(index, 1);
      } else {
        const safe = credentialAllowsEnvExposure(replacement.type)
          ? replacement
          : { ...replacement, exposeAsEnv: undefined };
        if (index < 0) {
          if (file.credentials.length >= MAX_CREDENTIALS) {
            throw new Error("credential store has reached its maximum entry count");
          }
          file.credentials.push(safe);
        } else file.credentials[index] = safe;
      }
      return true;
    });
    return matched;
  }

  /** Host-only durable cleanup. Private entries use the same cipher and atomic store lock. */
  stageRemoteLinkRetirement(credential: Credential, notBefore: number): string {
    const normalized = normalizeCredential(credential, true)!;
    let id = "";
    this.mutate("user", (_file, preserved) => {
      id = stageRetirement(preserved, normalized, this.cipher, notBefore);
      return true;
    });
    return id;
  }
  readyRemoteLinkRetirement(id: string, now: number): void {
    this.mutate("user", (_file, preserved) => readyRetirement(preserved, id, now));
  }
  claimRemoteLinkRetirement(now: number): RemoteLinkRetirementClaim | undefined {
    let claim: RemoteLinkRetirementClaim | undefined;
    this.mutate("user", (file, preserved) => {
      const project = this.readGuarded("project");
      if (!project.readable) return false;
      claim = claimRetirement(
        preserved,
        [...file.credentials, ...project.file.credentials],
        this.cipher,
        now,
      );
      return !!claim;
    });
    return claim;
  }
  finishRemoteLinkRetirement(
    claim: Pick<RemoteLinkRetirementClaim, "id" | "leaseId">,
    success: boolean,
    now: number,
  ): void {
    this.mutate("user", (_file, preserved) => finishRetirement(preserved, claim, success, now));
  }
  remoteLinkRetirementCount(): number {
    const state = this.readGuarded("user");
    if (!state.readable) throw new Error("unreadable credential cleanup store");
    return retirementCount(state.unknown);
  }

  /**
   * 只改元数据(label / exposeAsEnv / autoUseByAI / meta),保留 secret 原样。
   * 给 UI「编辑/开关」用 —— 渲染层拿不到明文 secret,故不能走 save(会清空)。
   * id 不存在则 no-op。
   */
  patch(
    scope: CredentialScope,
    id: string,
    fields: Partial<
      Pick<Credential, "label" | "exposeAsEnv" | "autoUseByAI" | "autoInjectByAI" | "meta">
    >,
  ): void {
    if (typeof id !== "string" || !id || id.length > MAX_CREDENTIAL_ID_CHARS || id.includes("\0")) {
      throw new Error("invalid credential id");
    }
    this.mutate(scope, (file) => {
      const idx = file.credentials.findIndex((c) => c.id === id);
      if (idx < 0) return false;
      const current = file.credentials[idx];
      const updated = normalizeCredential(
        {
          ...current,
          ...fields,
          ...(credentialAllowsEnvExposure(current.type) ? {} : { exposeAsEnv: undefined }),
        },
        true,
      )!;
      file.credentials[idx] = updated;
      return true;
    });
  }

  /**
   * Update an existing record while holding the store lock. The callback sees
   * the latest decrypted record and may return undefined to decline the write.
   * Unlike save(), this never recreates a deleted credential.
   */
  updateExisting(
    scope: CredentialScope,
    id: string,
    update: (current: Credential) => Credential | undefined,
  ): boolean {
    if (typeof id !== "string" || !id || id.length > MAX_CREDENTIAL_ID_CHARS || id.includes("\0")) {
      throw new Error("invalid credential id");
    }
    let changed = false;
    this.mutate(scope, (file) => {
      const idx = file.credentials.findIndex((credential) => credential.id === id);
      if (idx < 0) return false;
      const next = update(normalizeCredential(file.credentials[idx], true)!);
      if (!next) return false;
      const normalized = normalizeCredential(next, true)!;
      if (normalized.id !== id) throw new Error("credential update cannot change id");
      file.credentials[idx] = credentialAllowsEnvExposure(normalized.type)
        ? normalized
        : { ...normalized, exposeAsEnv: undefined };
      changed = true;
      return true;
    });
    return changed;
  }

  remove(scope: CredentialScope, id: string): void {
    if (typeof id !== "string" || !id || id.length > MAX_CREDENTIAL_ID_CHARS || id.includes("\0")) {
      throw new Error("invalid credential id");
    }
    this.mutate(scope, (file) => {
      const next = file.credentials.filter((c) => c.id !== id);
      if (next.length === file.credentials.length) return false;
      file.credentials = next;
      return true;
    });
  }

  /**
   * List credentials visible to an engine of the given settings scope.
   *   - "full" (default): merge user(~/.code-shell) then project, project wins —
   *     the host-application behavior.
   *   - "project": ONLY the project store. A project/isolated-scope engine
   *     (e.g. SDK-embedded) must never surface the host user's credentials —
   *     same host-isolation contract as {@link envExposures} and top-level env.
   */
  list(scope: "full" | "project" = "full"): Credential[] {
    return this.listWithStatus(scope).credentials;
  }

  /** Host maintenance of one exact layer; project shadowing must not hide a user record. */
  listLayerWithStatus(scope: CredentialScope): { credentials: Credential[]; readable: boolean } {
    const result = this.readGuarded(scope);
    return { credentials: result.file.credentials, readable: result.readable };
  }

  /** Preserve read failures so diagnostics can distinguish unknown state from an empty store. */
  listWithStatus(scope: "full" | "project" = "full"): {
    credentials: Credential[];
    readable: boolean;
  } {
    const result = this.listWithSources(scope);
    return {
      credentials: result.credentials.map(({ credential }) => credential),
      readable: result.readable,
    };
  }

  /**
   * Preserve the winning store layer for approval identities and Host snapshots.
   * `hidesUserEntry` marks a project entry that stands in for a different one
   * the user saved under the same id.
   */
  listWithSources(scope: "full" | "project" = "full"): {
    credentials: { credential: Credential; source: CredentialScope; hidesUserEntry?: true }[];
    readable: boolean;
  } {
    const byId = new Map<
      string,
      { credential: Credential; source: CredentialScope; hidesUserEntry?: true }
    >();
    const own = new Set<string>();
    const sameStore = this.pathFor("project") === this.pathFor("user");
    let readable = true;
    const scopes: CredentialScope[] = scope === "full" ? ["user", "project"] : ["project"];
    for (const source of scopes) {
      const result = this.readGuarded(source);
      readable = readable && result.readable;
      for (const credential of result.file.credentials) {
        // In the home directory both layers are the same file.
        if (source === "user") own.add(credential.id);
        const hides = source === "project" && !sameStore && own.has(credential.id);
        byId.set(credential.id, { credential, source, ...(hides ? { hidesUserEntry: true } : {}) });
      }
    }
    return { credentials: [...byId.values()], readable };
  }

  resolve(id: string, scope: "full" | "project" = "full"): Credential | undefined {
    return this.list(scope).find((c) => c.id === id);
  }

  /**
   * Credentials flagged "expose as env var" → a `{ ENV_NAME: secret }` map for
   * layering into the shell env (Engine.readShellEnv). This is the missing
   * consumer of `Credential.exposeAsEnv` — the UI/store recorded the flag but
   * nothing injected the secret, so `$FIGMA_TOKEN` was always empty.
   *
   * `scope` mirrors the engine's settings scope to keep the host-isolation
   * contract identical to top-level `env`:
   *   - "full": merge user(~/.code-shell) then project (project wins), matching
   *     `list()` precedence.
   *   - "project": ONLY the project store — a project-scoped engine must never
   *     surface the host user's credentials (SDK-embedding safety).
   * Only credentials with BOTH a non-empty exposeAsEnv and a non-empty secret
   * contribute; a later layer (project) overrides an earlier env name.
   */
  envExposures(scope: "full" | "project"): Record<string, string> {
    const out: Record<string, string> = {};
    const layers: Credential[][] =
      scope === "project"
        ? [this.read("project").credentials]
        : [this.read("user").credentials, this.read("project").credentials];
    for (const layer of layers) {
      for (const c of layer) {
        if (!credentialAllowsEnvExposure(c.type)) continue;
        const name = c.exposeAsEnv?.trim();
        if (name && typeof c.secret === "string" && c.secret.length > 0) {
          out[name] = c.secret;
        }
      }
    }
    return out;
  }

  listMasked(scope: "full" | "project" = "full"): MaskedCredential[] {
    return this.list(scope).map((c) => {
      const { secret, ...rest } = c;
      const available = isCredentialSecretAvailable(secret);
      return {
        ...rest,
        ...(credentialAllowsEnvExposure(c.type) ? {} : { exposeAsEnv: undefined }),
        hasSecret: available,
        secretHint: available ? credentialSecretHint(c.type, secret) : undefined,
        ...(c.type === "oauth" || isBrowserOAuthLinkCredential(c)
          ? { oauthStatus: summarizeOAuthCredentialSecret(secret) }
          : {}),
        ...(c.type === "cookie" ? { cookieExpiry: summarizeCookieExpiry(secret) } : {}),
      };
    });
  }
}
