import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";

type HubItemRange = NonNullable<SessionV3Params<"session-v2/items/read">["range"]>;
type Part = NonNullable<SessionV3Result<"session-v2/items/read">["range"]>;
type RangeReader = (turnId: string, itemId: string, range: HubItemRange) => Promise<{ part: Part }>;

const encoder = new TextEncoder();
const PART = 256 * 1024;
/** One field is at most a few journal pages; stop a reply loop that never ends. */
const MAX_PARTS = 4096;

export type HubFieldRead =
  | { status: "ok"; text: string }
  | { status: "archived" | "withheld" | "missing" };

/**
 * Read one large field through the adapter's range reader. Offsets are UTF-8
 * bytes; every part must continue exactly where the previous one ended.
 */
export async function readHubField(
  read: RangeReader,
  address: { turnId: string; itemId: string },
  field: HubItemRange["field"],
  path?: string,
): Promise<HubFieldRead> {
  let range: HubItemRange = { field, offset: 0, length: PART, ...(path ? { path } : {}) };
  let text = "";
  for (let parts = 0; parts < MAX_PARTS; parts++) {
    const { part } = await read(address.turnId, address.itemId, range);
    if (part.status !== "ok") return { status: part.status };
    const size = encoder.encode(part.text).length;
    if (part.field !== field || part.offset !== range.offset || (!part.end && size === 0))
      throw new Error("Invalid range reply");
    text += part.text;
    if (part.end) return { status: "ok", text };
    range = { ...range, offset: range.offset + size };
  }
  throw new Error("Range reply did not end");
}
