import { HistoryCursorCodec, type HistoryCursorScope } from "./session-history-cursor.js";

export type ChangeKey = {
  ordinal: number;
  kind: "turns" | "items" | "removed";
  turnId: string;
  itemId: string;
};

export type Recovery = {
  after: ChangeKey;
  entries: number;
  bytes: number;
  /** The last head whose remaining rows were within budget. Never a query ceiling. */
  checked: number;
};

const identity = (position: Recovery) => JSON.stringify(position);

/**
 * The complete BINARY sort key can exceed the wire limit even for one id.
 * Keep only bounded key and accounting state, never bodies or SQL rowids.
 * The regular encrypted history cursor authenticates the scope, incarnation
 * and digest of that state. Retries can reuse a token after its row moves.
 */
export class ChangeCursors {
  private readonly positions = new Map<string, Recovery>();
  constructor(private readonly codec: HistoryCursorCodec) {}

  seal(scope: HistoryCursorScope, incarnation: string, position: Recovery) {
    const token = this.codec.seal(scope, {
      incarnation,
      ordinal: position.after.ordinal,
      ordinalInFrame: 0,
      direction: "asc",
      includeAnchor: false,
      id: identity(position),
    });
    this.positions.set(token, position);
    if (this.positions.size > 2048) this.positions.delete(this.positions.keys().next().value!);
    return token;
  }

  open(scope: HistoryCursorScope, incarnation: string | null, token: string) {
    const cursor = this.codec.open(scope, token, incarnation);
    if (cursor.status !== "ok") return cursor;
    const position = this.positions.get(token);
    if (!position || !cursor.matches(identity(position))) return { status: "expired" } as const;
    return { status: "ok", position } as const;
  }
}
