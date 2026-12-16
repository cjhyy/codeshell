import { expect, test } from "bun:test";
import { v3Cursor } from "@cjhyy/code-shell-core/session-v2";
import {
  HistoryCursorCodec,
  type HistoryCursorAnchor,
  type HistoryCursorScope,
} from "./session-history-cursor.js";

// Synthetic placeholder data only.
const incarnation = "a".repeat(64);
const scope: HistoryCursorScope = {
  hostId: "host-1",
  sessionId: "session-1",
  access: "device:one",
  method: "items",
  turnId: "turn-1",
  parentItemId: "agent-1",
};
const anchor: HistoryCursorAnchor = {
  incarnation,
  direction: "asc",
  includeAnchor: false,
  ordinal: 7,
  ordinalInFrame: 10,
  id: "界".repeat(503) + ":block:10",
};
const opened = (codec: HistoryCursorCodec, token: string, at = scope, current = incarnation) =>
  codec.open(at, token, current);

test("a cursor returns its position and proves the anchor's complete id", () => {
  const codec = new HistoryCursorCodec();
  for (const direction of ["asc", "desc"] as const)
    for (const includeAnchor of [false, true]) {
      const token = codec.seal(scope, { ...anchor, direction, includeAnchor });
      const cursor = opened(codec, token);
      if (cursor.status !== "ok") throw new Error(cursor.status);
      expect(cursor).toMatchObject({ direction, includeAnchor, ordinal: 7, ordinalInFrame: 10 });
      expect(cursor.matches(anchor.id)).toBe(true);
      // Neither a prefix nor an id that merely shares the position is the anchor.
      expect(cursor.matches(anchor.id.slice(0, -1))).toBe(false);
      expect(cursor.matches("界".repeat(503) + ":block:11")).toBe(false);
    }
});

test("every cursor has one size inside the protocol limit, whatever the ids are", () => {
  const codec = new HistoryCursorCodec();
  expect(anchor.id.length).toBe(512);
  expect(Buffer.byteLength(anchor.id)).toBe(1518);
  const long = codec.seal(
    { ...scope, turnId: "轮".repeat(512), parentItemId: "父".repeat(512) },
    { ...anchor, ordinal: Number.MAX_SAFE_INTEGER, ordinalInFrame: Number.MAX_SAFE_INTEGER },
  );
  const short = codec.seal(
    { hostId: "h", sessionId: "s", access: "", method: "turns" },
    { ...anchor, ordinal: 0, ordinalInFrame: 0, id: "t" },
  );
  expect(long.length).toBe(short.length);
  expect(long.length).toBeLessThanOrEqual(256);
  expect(v3Cursor.safeParse(long).success).toBe(true);
  expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
  // A random nonce: the same position is never the same token.
  expect(codec.seal(scope, anchor)).not.toBe(codec.seal(scope, anchor));
  const max = opened(
    codec,
    long,
    { ...scope, turnId: "轮".repeat(512), parentItemId: "父".repeat(512) },
    incarnation,
  );
  expect(max).toMatchObject({
    status: "ok",
    ordinal: Number.MAX_SAFE_INTEGER,
    ordinalInFrame: Number.MAX_SAFE_INTEGER,
  });
});

test("a cursor is refused outside the exact scope it was sealed for", () => {
  const codec = new HistoryCursorCodec();
  const token = codec.seal(scope, anchor);
  expect(opened(codec, token).status).toBe("ok");
  const others: HistoryCursorScope[] = [
    { ...scope, hostId: "host-2" },
    { ...scope, sessionId: "session-2" },
    { ...scope, access: "device:two" },
    { ...scope, method: "turns" },
    { ...scope, turnId: "turn-2" },
    { ...scope, turnId: undefined },
    { ...scope, parentItemId: "agent-2" },
    { ...scope, parentItemId: undefined },
    // The same characters split differently between two fields.
    { ...scope, hostId: "host-1session", sessionId: "-1" },
    { ...scope, turnId: "turn-1agent", parentItemId: "-1" },
    { ...scope, turnId: undefined, parentItemId: "turn-1" },
  ];
  for (const other of others) expect(opened(codec, token, other)).toEqual({ status: "invalid" });
  // Another process has another key.
  expect(opened(new HistoryCursorCodec(), token)).toEqual({ status: "invalid" });
});

test("a cursor of another incarnation is expired, not invalid", () => {
  const codec = new HistoryCursorCodec();
  const token = codec.seal(scope, anchor);
  expect(opened(codec, token, scope, "b".repeat(64))).toEqual({ status: "expired" });
  // The scope is checked first: a foreign cursor learns nothing about incarnations.
  expect(opened(codec, token, { ...scope, access: "other" }, "b".repeat(64))).toEqual({
    status: "invalid",
  });
});

test("any changed character and any other spelling of the same bytes is refused", () => {
  const codec = new HistoryCursorCodec();
  const token = codec.seal(scope, anchor);
  for (let i = 0; i < token.length; i++) {
    const replaced = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
    expect(opened(codec, replaced)).toEqual({ status: "invalid" });
  }
  const bytes = Buffer.from(token, "base64url");
  const spellings = [
    "",
    token + "=",
    token + "A",
    token.slice(0, -1),
    " " + token,
    token + "\n",
    token.slice(0, 64) + "\n" + token.slice(64),
    bytes.toString("base64"),
    bytes.toString("hex"),
    token.replaceAll("-", "+").replaceAll("_", "/") + "=",
    "x".repeat(2000),
  ];
  for (const spelling of spellings) {
    // Each of these is another text; whichever decode to the same bytes are still refused.
    if (spelling !== token) expect(opened(codec, spelling)).toEqual({ status: "invalid" });
  }
  expect(opened(codec, token).status).toBe("ok");
});

test("a position that is not an index position cannot be sealed", () => {
  const codec = new HistoryCursorCodec();
  for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    expect(() => codec.seal(scope, { ...anchor, ordinal: bad })).toThrow(RangeError);
    expect(() => codec.seal(scope, { ...anchor, ordinalInFrame: bad })).toThrow(RangeError);
  }
});
