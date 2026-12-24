/**
 * One write permit shared between the caller waiting for a write and the worker
 * performing it: 0 = open, 1 = claimed by the writer, -1 = revoked by the caller.
 */

/** Called by the durable owner after acquiring its lock, before any effect. */
export function claimBusinessCommit(permit: Int32Array): void {
  if (Atomics.compareExchange(permit, 0, 0, 1) !== 0) throw new Error("Document write was revoked");
}
