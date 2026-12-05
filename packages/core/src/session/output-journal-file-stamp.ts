import { fstatSync, type BigIntStats } from "node:fs";

/** Preserve the on-disk version binding used by the output journal and its receipts. */
export function stampOutputFileStats(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function stampOutputDescriptor(fd: number): string {
  return stampOutputFileStats(fstatSync(fd, { bigint: true }));
}
