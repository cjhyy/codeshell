/**
 * Paging cursors of the Session history index: opaque, encrypted, and usable
 * only for the method, direction, Session, incarnation, access domain and
 * filter they were issued for.
 *
 *   const codec = new HistoryCursorCodec();            // one key per process
 *   const token = codec.seal(scope, { incarnation, direction, includeAnchor, ordinal, ordinalInFrame, id });
 *   const cursor = codec.open(scope, token, incarnation);
 *   if (cursor.status === "ok") { ...find the row at the position, cursor.matches(itsId) }
 *
 * A cursor holds a row's index position and the SHA-256 of its complete id,
 * never the id: ids are up to 512 characters and a cursor at most 1024. The
 * reader finds the row at that position and proves it with `matches`; a row
 * that is gone, or another row under the same id elsewhere, is not the anchor.
 * AES-256-GCM as in the directory: process key, random nonce, the scope as
 * associated data. Every token has the same length.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export interface HistoryCursorScope {
  hostId: string;
  sessionId: string;
  /** The access domain the caller authenticated for this connection. Never from the client. */
  access: string;
  method: "turns" | "items" | "changes";
  /** The filters of an `items` listing. Absent and present are different scopes. */
  turnId?: string;
  parentItemId?: string;
  type?: string;
}

export interface HistoryCursorPosition {
  direction: "asc" | "desc";
  /** Whether the row at the position is itself part of the page. */
  includeAnchor: boolean;
  ordinal: number;
  /** 0 for a turn. */
  ordinalInFrame: number;
}

export interface HistoryCursorAnchor extends HistoryCursorPosition {
  incarnation: string;
  /** The complete `turnId` or `itemId` of the row at the position. */
  id: string;
}

export type OpenedHistoryCursor =
  | (HistoryCursorPosition & { status: "ok"; matches(id: string): boolean })
  /** Authentic, but the Session or its journal is another one now: open it again. */
  | { status: "expired" }
  /** Not a cursor this process issued for this scope. */
  | { status: "invalid" };

const NONCE = 12;
const TAG = 16;
// version, flags, incarnation digest, ordinal, ordinalInFrame, id digest, zero padding
const BODY = 1 + 1 + 16 + 8 + 8 + 32 + 2;
const TOKEN = /^[A-Za-z0-9_-]{128}$/;
const DESC = 1;
const INCLUSIVE = 2;

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();
const associated = (scope: HistoryCursorScope) =>
  Buffer.from(
    JSON.stringify([
      "session-history-cursor/1",
      scope.hostId,
      scope.sessionId,
      scope.access,
      scope.method,
      scope.turnId ?? null,
      scope.parentItemId ?? null,
      ...(scope.type ? [scope.type] : []),
    ]),
  );

export class HistoryCursorCodec {
  private readonly key = randomBytes(32);

  seal(scope: HistoryCursorScope, anchor: HistoryCursorAnchor): string {
    for (const n of [anchor.ordinal, anchor.ordinalInFrame])
      if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Invalid history position");
    const body = Buffer.alloc(BODY);
    body[0] = 1;
    body[1] = (anchor.direction === "desc" ? DESC : 0) | (anchor.includeAnchor ? INCLUSIVE : 0);
    sha256(anchor.incarnation).copy(body, 2, 0, 16);
    body.writeBigUInt64BE(BigInt(anchor.ordinal), 18);
    body.writeBigUInt64BE(BigInt(anchor.ordinalInFrame), 26);
    sha256(anchor.id).copy(body, 34);
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(associated(scope));
    return Buffer.concat([
      nonce,
      cipher.update(body),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
  }

  /**
   * `incarnation` is the one the Session was just projected with; `null` when it
   * has published nothing, so an authentic cursor of this scope can only be `expired`.
   */
  open(scope: HistoryCursorScope, token: string, incarnation: string | null): OpenedHistoryCursor {
    const invalid = { status: "invalid" } as const;
    if (typeof token !== "string" || !TOKEN.test(token)) return invalid;
    const bytes = Buffer.from(token, "base64url");
    // One spelling per token: no padding, no other alphabet, no spare bits.
    if (bytes.length !== NONCE + BODY + TAG || bytes.toString("base64url") !== token)
      return invalid;
    let body: Buffer;
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, NONCE));
      cipher.setAAD(associated(scope));
      cipher.setAuthTag(bytes.subarray(-TAG));
      body = Buffer.concat([cipher.update(bytes.subarray(NONCE, -TAG)), cipher.final()]);
    } catch {
      return invalid;
    }
    const flags = body[1]!;
    const ordinal = body.readBigUInt64BE(18);
    const ordinalInFrame = body.readBigUInt64BE(26);
    const limit = BigInt(Number.MAX_SAFE_INTEGER);
    if (
      body[0] !== 1 ||
      flags > (DESC | INCLUSIVE) ||
      ordinal > limit ||
      ordinalInFrame > limit ||
      body[66] !== 0 ||
      body[67] !== 0
    )
      return invalid;
    if (incarnation === null || !sha256(incarnation).subarray(0, 16).equals(body.subarray(2, 18)))
      return { status: "expired" };
    const digest = Buffer.from(body.subarray(34, 66));
    return {
      status: "ok",
      direction: flags & DESC ? "desc" : "asc",
      includeAnchor: (flags & INCLUSIVE) !== 0,
      ordinal: Number(ordinal),
      ordinalInFrame: Number(ordinalInFrame),
      matches: (id) => sha256(id).equals(digest),
    };
  }
}
