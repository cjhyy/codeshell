import { describe, expect, test } from "bun:test";
import { HeadlessApprovalBackend, PermissionClassifier } from "./permission.js";
import { liveProfileCeilings } from "../profile/permission-ceiling.js";
import type { PermissionMode, PermissionRule } from "../types.js";

const write = ["Write", { file_path: "/w/a.ts", content: "x" }] as const;
const read = ["Read", { file_path: "/w/a.ts" }] as const;
const lsShell = ["Bash", { command: "ls" }] as const;
const rmShell = ["Bash", { command: "rm -rf build" }] as const;
// Host default rules allow reads; a plan ceiling must keep honouring them.
const allowRead: PermissionRule = { tool: "Read", decision: "allow" };

function classifier(
  mode: PermissionMode,
  ceilings?: PermissionMode[],
  rules: PermissionRule[] = [],
) {
  const value = new PermissionClassifier(rules, mode, new HeadlessApprovalBackend("approve-all"));
  if (ceilings) value.setCeiling(() => ceilings);
  return value;
}

describe("profile permission ceiling at each tool decision", () => {
  test("no ceiling keeps today's decisions for every mode", () => {
    for (const mode of [
      "default",
      "auto",
      "acceptEdits",
      "bypassPermissions",
      "dontAsk",
      "plan",
    ] as const) {
      const plain = new PermissionClassifier([], mode, new HeadlessApprovalBackend("approve-all"));
      const unbounded = classifier(mode, []);
      for (const [tool, args] of [write, read, lsShell, rmShell])
        expect(unbounded.classify(tool, { ...args })).toBe(plain.classify(tool, { ...args }));
    }
  });

  test("bypass under a default ceiling asks instead of allowing, and is not auto-approved", async () => {
    const value = new PermissionClassifier(
      [],
      "bypassPermissions",
      new HeadlessApprovalBackend("deny-all"),
    );
    value.setCeiling(() => ["default"]);
    expect(value.classify(...write)).toBe("ask");
    expect((await value.handleAskResult(...write)).approved).toBe(false);
  });

  test("a plan ceiling only reads: writes and unsafe shell are denied even with an allow rule", () => {
    const allowWrite: PermissionRule = { tool: "Write", decision: "allow" };
    const value = classifier("bypassPermissions", ["plan"], [allowWrite, allowRead]);
    expect(value.classify(...write)).toBe("deny");
    expect(value.classify(...rmShell)).toBe("deny");
    expect(value.classify(...read)).toBe("allow");
    expect(value.classify(...lsShell)).toBe("allow");
  });

  test("a Session's blanket shell allow rule cannot lift a plan ceiling", () => {
    const allowShell: PermissionRule = { tool: "Bash", decision: "allow" };
    const value = classifier("default", ["plan"], [allowShell, allowRead]);
    expect(value.classify(...rmShell)).toBe("deny");
    expect(value.classify(...lsShell)).toBe("allow");
    expect(classifier("default", [], [allowShell]).classify(...rmShell)).toBe("allow");
  });

  test("a dontAsk ceiling turns asks into denials", () => {
    const value = classifier("default", ["dontAsk"]);
    expect(value.classify(...rmShell)).toBe("deny");
    expect(value.classify(...write)).toBe("deny");
    expect(value.classify(...lsShell)).toBe("allow");
  });

  test("a mid-run mode switch to bypass stays bounded by the live ceiling", () => {
    const value = classifier("default", ["default"]);
    value.reconfigure("bypassPermissions", new HeadlessApprovalBackend("approve-all"));
    expect(value.classify(...write)).toBe("ask");
  });

  test("a throwing ceiling source fails closed to read-only", () => {
    const value = classifier("bypassPermissions", undefined, [allowRead]);
    value.setCeiling(() => {
      throw new Error("profile store unreadable");
    });
    expect(value.classify(...write)).toBe("deny");
    expect(value.classify(...read)).toBe("allow");
  });

  test("a narrowed definition applies to the next decision; a widened one cannot exceed the pin", () => {
    let ceiling: PermissionMode | undefined = "default";
    const source = liveProfileCeilings(
      () => "writer",
      () => ({ permissionCeiling: ceiling }),
    );
    const value = classifier("bypassPermissions");
    value.setCeiling(source);
    expect(value.classify(...write)).toBe("ask");
    ceiling = "plan";
    expect(value.classify(...write)).toBe("deny");
    ceiling = "bypassPermissions";
    expect(value.classify(...write)).toBe("ask");
    expect(source()).toEqual(["default", "bypassPermissions"]);
  });

  test("a deleted definition keeps the pinned ceiling; no profile means no ceiling", () => {
    let present = true;
    const source = liveProfileCeilings(
      () => "writer",
      () => (present ? { permissionCeiling: "plan" as const } : undefined),
    );
    expect(source()).toEqual(["plan"]);
    present = false;
    expect(source()).toEqual(["plan"]);
    expect(
      liveProfileCeilings(
        () => undefined,
        () => undefined,
      )(),
    ).toEqual([]);
  });
});
