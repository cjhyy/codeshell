// Shared by the RN/browser transport and the computer connector. No Web/Node globals.
const frameLimit = 65536;
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
type Part = {
  type: "part";
  channelId: string;
  messageId: string;
  index: number;
  count: number;
  data: string;
};
type Message = { type: "msg"; channelId: string; data: string };
const invalid = () => new Error("Invalid gateway message");

export function gatewayFrames(
  channelId: string,
  data: string,
  limit: number,
  messageId: string,
): string[] {
  if (!data || bytes(data) > limit) throw invalid();
  const single = JSON.stringify({ type: "msg", channelId, data });
  if (bytes(single) <= frameLimit) return [single];
  const chunks: string[] = [];
  // Leave room for the worst permitted number of JSON headers and escapes.
  const envelope = bytes(
    JSON.stringify({ type: "part", channelId, messageId, index: 127, count: 128, data: "" }),
  );
  let start = 0,
    size = envelope;
  for (let pos = 0; pos < data.length; ) {
    const cp = data.codePointAt(pos)!;
    const width = cp > 0xffff ? 2 : 1;
    const escaped = cp < 32 || cp === 34 || cp === 92 || (cp >= 0xd800 && cp <= 0xdfff);
    const n = escaped
      ? JSON.stringify(data.slice(pos, pos + width)).length - 2
      : cp < 128
        ? 1
        : cp < 2048
          ? 2
          : cp < 65536
            ? 3
            : 4;
    if (size + n > frameLimit) {
      if (chunks.length >= 127 || start === pos) throw invalid();
      chunks.push(data.slice(start, pos));
      size = envelope;
      start = pos;
    }
    size += n;
    pos += width;
  }
  chunks.push(data.slice(start));
  return chunks.map((data, index) =>
    JSON.stringify({ type: "part", channelId, messageId, index, count: chunks.length, data }),
  );
}

export class GatewayReader {
  private current?: {
    messageId: string;
    count: number;
    parts: string[];
    size: number;
    deadline: number;
  };
  constructor(private readonly limit: number) {}
  read(frame: Part | Message): string | undefined {
    if (typeof frame.data !== "string" || !frame.data) throw invalid();
    const size = bytes(frame.data);
    if (frame.type === "msg") {
      if (this.current || size > this.limit) throw invalid();
      return frame.data;
    }
    const { messageId, index, count } = frame;
    if (
      frame.type !== "part" ||
      typeof messageId !== "string" ||
      !messageId ||
      messageId.length > 128 ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 128
    )
      throw invalid();
    const state = (this.current ??= {
      messageId,
      count,
      parts: [],
      size: 0,
      deadline: Date.now() + 10000,
    });
    if (
      state.messageId !== messageId ||
      state.count !== count ||
      state.parts.length !== index ||
      state.deadline <= Date.now() ||
      (state.size += size) > this.limit
    )
      throw invalid();
    state.parts.push(frame.data);
    if (state.parts.length < count) return;
    this.current = undefined;
    return state.parts.join("");
  }
}
