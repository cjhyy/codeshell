import { expect, test } from "bun:test";
import { ExternalRuntimeVersions } from "./external-runtime-versions.js";

const high = "0.200.0";
const low = "0.180.0";
const belowMinimum = (version: string) => version === low;

test.each(["cancelled", "failed", "identity changed"])(
  "an independent %s check leaves another probe's measured low version publishable and cached",
  async (outcome) => {
    const notices: (string | null | undefined)[] = [];
    const versions = new ExternalRuntimeVersions(8, () => notices.push(versions.workspaceObservation("A")?.version));
    const waiting = Promise.withResolvers<string>();
    const start = versions.admit("A", () => waiting.promise, belowMinimum);
    expect(versions.admit("A", () => { throw new Error("duplicate probe"); }, belowMinimum)).toBe(start);
    const check = versions.checkWorkspace("A", async () => {
      if (outcome === "failed") return undefined;
      throw new Error(outcome);
    }, belowMinimum);
    if (outcome === "failed") expect(await check).toBeUndefined();
    else await expect(check).rejects.toThrow(outcome);
    expect(notices).toEqual([]);
    waiting.resolve(low);
    expect(await start).toBe(low);
    expect(versions.workspaceObservation("A")?.version).toBe(low);
    expect(await versions.admit("A", () => { throw new Error("cached probe lost"); }, belowMinimum)).toBe(low);
    expect(notices).toEqual([low]);
  },
);

test.each([low, high, null])(
  "completed check %s updates a published low admission while an independent check was in flight",
  async (newer) => {
    const notices: (string | null | undefined)[] = [];
    const versions = new ExternalRuntimeVersions(8, () => notices.push(versions.workspaceObservation("A")?.version));
    const launch = Promise.withResolvers<string>();
    const manual = Promise.withResolvers<string | null>();
    const starting = versions.admit("A", () => launch.promise, belowMinimum);
    const checking = versions.checkWorkspace("A", () => manual.promise, belowMinimum);
    launch.resolve(low);
    expect(await starting).toBe(low);
    expect(versions.workspaceObservation("A")?.version).toBe(low);
    expect(notices).toEqual([low]);
    const expiry = versions.workspaceObservation("A")?.expires;
    manual.resolve(newer);
    expect(await checking).toBe(newer);
    expect(versions.workspaceObservation("A")?.version).toBe(newer ?? low);
    if (newer === null) {
      expect(versions.workspaceObservation("A")?.expires).toBe(expiry);
      expect(notices).toEqual([low]);
    } else expect(notices).toEqual([low, newer]);
    // A presentation-only check cannot supply a launch probe from the cache.
    let executed = 0;
    expect(await versions.admit("A", async () => { executed++; return high; }, belowMinimum)).toBe(high);
    expect(executed).toBe(1);
  },
);

test.each([low, high, null])("a completed newer check %s is never overwritten by a delayed admission", async (newer) => {
  const notices: (string | null | undefined)[] = [];
  const versions = new ExternalRuntimeVersions(2, () => notices.push(versions.workspaceObservation("A")?.version));
  const waiting = Promise.withResolvers<string>();
  const starting = versions.admit("A", () => waiting.promise, belowMinimum);
  expect(await versions.checkWorkspace("A", async () => newer, belowMinimum)).toBe(newer);
  waiting.resolve(low);
  expect(await starting).toBe(low);
  expect(versions.workspaceObservation("A")?.version).toBe(newer);
  expect(notices).toEqual([newer]);
});

test("a newer successful admission wins over an older explicit check that finishes late", async () => {
  const versions = new ExternalRuntimeVersions(8);
  const waiting = Promise.withResolvers<string>();
  const checking = versions.checkWorkspace("A", () => waiting.promise, belowMinimum);
  const settled = checking.catch((error: unknown) => error);
  expect(await versions.admit("A", async () => low, belowMinimum)).toBe(low);
  waiting.resolve(high);
  expect(await settled).toMatchObject({ message: expect.stringContaining("superseded") });
  expect(versions.workspaceObservation("A")?.version).toBe(low);
});

test("a bounded observation cache retains known evidence even when another scope's probe fails", async () => {
  const versions = new ExternalRuntimeVersions(1);
  expect(await versions.admit("A", async () => low, belowMinimum)).toBe(low);
  expect(await versions.checkWorkspace("B", async () => undefined, belowMinimum)).toBeUndefined();
  expect(versions.workspaceObservation("A")?.version).toBe(low);
  expect(versions.workspaceObservation("B")).toBeUndefined();
  expect(await versions.checkWorkspace("B", async () => null, belowMinimum)).toBeNull();
  expect(versions.workspaceObservation("B")?.version).toBeNull();
  expect(versions.workspaceObservation("A")).toBeUndefined();
});

test("only a newer completed refusal blocks a measured launch, even after a presentation-only upgrade", async () => {
  const versions = new ExternalRuntimeVersions(8);
  const original = versions.prepareAdmission("A", async () => high, belowMinimum);
  expect(await original.version).toBe(high);
  expect(original.blockingVersion()).toBeUndefined();
  expect(await versions.checkWorkspace("B", async () => low, belowMinimum)).toBe(low);
  expect(await versions.checkWorkspace("A", async () => undefined, belowMinimum)).toBeUndefined();
  expect(original.blockingVersion()).toBeUndefined();
  expect(await versions.checkWorkspace("A", async () => low, belowMinimum)).toBe(low);
  expect(original.blockingVersion()).toBe(low);
  expect(await versions.checkWorkspace("A", async () => high, belowMinimum)).toBe(high);
  expect(versions.workspaceObservation("A")?.version).toBe(high);
  expect(original.blockingVersion()).toBe(low);
  const replacement = versions.prepareAdmission("A", async () => high, belowMinimum);
  expect(await replacement.version).toBe(high);
  expect(replacement.blockingVersion()).toBeUndefined();
});

test("an older check can publish while a newer independent launch is still measuring", async () => {
  const versions = new ExternalRuntimeVersions(8);
  const manual = Promise.withResolvers<string>();
  const launch = Promise.withResolvers<string>();
  const checking = versions.checkWorkspace("A", () => manual.promise, belowMinimum);
  const starting = versions.prepareAdmission("A", () => launch.promise, belowMinimum);
  manual.resolve(low);
  expect(await checking).toBe(low);
  expect(versions.workspaceObservation("A")?.version).toBe(low);
  expect(versions.prepareAdmission("A", () => { throw new Error("duplicate probe"); }, belowMinimum)).toBe(starting);
  launch.resolve(high);
  expect(await starting.version).toBe(high);
  expect(starting.blockingVersion()).toBeUndefined();
  expect(versions.workspaceObservation("A")?.version).toBe(high);
});
