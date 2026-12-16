/** UTF-8 scalar widths, including the replacement used for an unpaired surrogate.
 * No Buffer or TextEncoder dependency on the browser and React Native paths. */
function width(point: number): number {
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}

export function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; ) {
    const n = width(value.codePointAt(i)!);
    bytes += n;
    i += n === 4 ? 2 : 1;
  }
  return bytes;
}

export function utf8Prefix(value: string, limit: number): string {
  if (value.length * 3 <= limit) return value;
  let i = 0;
  while (i < value.length) {
    const n = width(value.codePointAt(i)!);
    if (n > limit) break;
    limit -= n;
    i += n === 4 ? 2 : 1;
  }
  return value.slice(0, i);
}

/** A surrogate sorts after U+E000..U+FFFF once its pair is one code point. */
const rank = (unit: number) =>
  unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit;

/** Code point order: the order SQLite gives UTF-8 text under `BINARY`. */
export function compareIds(a: string, b: string): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return rank(x) - rank(y);
  }
  return a.length - b.length;
}
