/**
 * Hermes ships TextEncoder but not always TextDecoder. The shared output
 * journal / history view code decodes Host frames with
 * `new TextDecoder("utf-8", { fatal: true })` and relies on malformed input
 * throwing, so this fallback is a strict UTF-8 decoder (UTF-8 only).
 */
class StrictUtf8Decoder {
  readonly encoding = "utf-8";
  readonly fatal: boolean;
  readonly ignoreBOM = false;

  constructor(label = "utf-8", options: { fatal?: boolean } = {}) {
    if (!/^utf-?8$/i.test(label)) throw new RangeError(`Unsupported encoding: ${label}`);
    this.fatal = options.fatal === true;
  }

  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return "";
    const bytes =
      input instanceof Uint8Array
        ? input
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input);
    let out = "";
    let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    const bad = (): number => {
      if (this.fatal) throw new TypeError("The encoded data was not valid utf-8");
      out += "�";
      return 1;
    };
    while (i < bytes.length) {
      const b0 = bytes[i]!;
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        i += 1;
        continue;
      }
      const need =
        b0 >= 0xc2 && b0 <= 0xdf
          ? 1
          : b0 >= 0xe0 && b0 <= 0xef
            ? 2
            : b0 >= 0xf0 && b0 <= 0xf4
              ? 3
              : -1;
      if (need < 0 || i + need >= bytes.length) {
        i += bad();
        continue;
      }
      let code = b0 & (need === 1 ? 0x1f : need === 2 ? 0x0f : 0x07);
      let ok = true;
      for (let k = 1; k <= need; k++) {
        const b = bytes[i + k]!;
        if ((b & 0xc0) !== 0x80) {
          ok = false;
          break;
        }
        code = (code << 6) | (b & 0x3f);
      }
      const overlong = (need === 2 && code < 0x800) || (need === 3 && code < 0x10000);
      if (!ok || overlong || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        i += bad();
        continue;
      }
      out += String.fromCodePoint(code);
      i += need + 1;
    }
    return out;
  }
}

if (typeof globalThis.TextDecoder === "undefined") {
  (globalThis as { TextDecoder?: unknown }).TextDecoder = StrictUtf8Decoder;
}

export { StrictUtf8Decoder };
