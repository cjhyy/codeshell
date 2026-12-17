import { describe, expect, test } from "bun:test";
import { PermissionClassifier, type ApprovalBackend } from "./permission.js";
import type { PermissionMode } from "../types.js";

const write = ["Write", { file_path: "/w/a.ts", content: "x" }] as const;

/**
 * The run as it really executes, with the channel to a person counted. What an
 * interface shows for the Session is not an input here: there is no way to pass it.
 */
function run(actual: PermissionMode, ceilings?: PermissionMode[]) {
  const asked: Array<{ explicit: boolean }> = [];
  const person: ApprovalBackend = {
    async requestApproval(_request, options) {
      asked.push({ explicit: options?.requireExplicitApproval === true });
      return { approved: false };
    },
  };
  const classifier = new PermissionClassifier([], actual, person);
  if (ceilings) classifier.setCeiling(() => ceilings);
  return { classifier, asked };
}

describe("B-19: a tool request is decided by the run's actual permission", () => {
  for (const actual of ["default", "acceptEdits", "plan", "auto"] as const)
    test(`a run that is really ${actual} is never approved automatically`, async () => {
      const { classifier, asked } = run(actual);
      const first = await classifier.handleAskResult(...write);
      const second = await classifier.handleAskResult(...write);
      expect([first.approved, second.approved]).toEqual([false, false]);
      // Two identical requests are two separate questions to the person.
      expect(asked).toHaveLength(2);
    });

  test("a dontAsk run is refused without asking anyone", async () => {
    const { classifier, asked } = run("dontAsk");
    expect(await classifier.handleAskResult(...write)).toMatchObject({
      approved: false,
      failure: "policy_denied",
    });
    expect(asked).toEqual([]);
  });

  test("a run that really has full access is approved once, with nobody asked", async () => {
    const { classifier, asked } = run("bypassPermissions");
    expect(await classifier.handleAskResult(...write)).toEqual({ approved: true });
    expect(asked).toEqual([]);
  });

  for (const ceiling of ["default", "acceptEdits", "plan", "auto"] as const)
    test(`full access narrowed by a ${ceiling} ceiling goes to a person`, async () => {
      const { classifier, asked } = run("bypassPermissions", [ceiling]);
      expect((await classifier.handleAskResult(...write)).approved).toBe(false);
      expect(asked).toHaveLength(1);
    });

  test("a forced review reaches a person even under full access, marked as explicit", async () => {
    const { classifier, asked } = run("bypassPermissions");
    await classifier.handleAskResult(...write, undefined, { requireExplicitApproval: true });
    expect(asked).toEqual([{ explicit: true }]);
  });

  test("a request withdrawn before it is asked is not answered by anyone", async () => {
    const { classifier, asked } = run("default");
    const withdrawn = new AbortController();
    withdrawn.abort();
    const result = await classifier.handleAskResult(...write, undefined, {
      signal: withdrawn.signal,
    });
    expect(result.approved).toBe(false);
    expect(asked).toEqual([]);
  });
});
