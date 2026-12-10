import { describe, expect, test } from "bun:test";
import {
  externalDecisionPayload,
  kernelApproveParams,
  readApprovalSubmission,
} from "./approval-submission.js";

describe("reading a window's approval call", () => {
  test("a person's decision travels as one object and keeps their marker", () => {
    expect(
      readApprovalSubmission([
        {
          sessionId: "s",
          requestId: "r",
          decision: "approve",
          scope: "session",
          pathScope: "dir",
          manual: true,
        },
      ]),
    ).toEqual({
      sessionId: "s",
      requestId: "r",
      decision: "approve",
      scope: "session",
      pathScope: "dir",
      manual: true,
    });
    expect(
      readApprovalSubmission([
        { requestId: "r", decision: "approve", answer: "main", manual: true },
      ]),
    ).toEqual({ requestId: "r", decision: "approve", answer: "main", manual: true });
  });

  test("only an explicit true marks a decision as a person's", () => {
    for (const manual of [undefined, false, "true", 1])
      expect(readApprovalSubmission([{ requestId: "r", decision: "approve", manual }])).toEqual({
        requestId: "r",
        decision: "approve",
      });
  });

  test("the positional forms carry no marker", () => {
    expect(readApprovalSubmission(["s", "r", "deny", "quick chat is no longer active"])).toEqual({
      sessionId: "s",
      requestId: "r",
      decision: "deny",
      reason: "quick chat is no longer active",
    });
    expect(readApprovalSubmission(["s", "r", "approve", undefined, "main"])).toEqual({
      sessionId: "s",
      requestId: "r",
      decision: "approve",
      answer: "main",
    });
    expect(
      readApprovalSubmission(["s", "r", "approve", undefined, undefined, "project", "file"]),
    ).toEqual({
      sessionId: "s",
      requestId: "r",
      decision: "approve",
      scope: "project",
      pathScope: "file",
    });
    // The legacy single-session form: scope and pathScope sit after the answer slot.
    expect(readApprovalSubmission(["r", "approve"])).toEqual({
      requestId: "r",
      decision: "approve",
    });
    expect(
      readApprovalSubmission(["r", "approve", undefined, undefined, "session", "dir"]),
    ).toEqual({ requestId: "r", decision: "approve", scope: "session", pathScope: "dir" });
  });

  test("anything but an approval is a denial, and unknown ranges are dropped", () => {
    expect(
      readApprovalSubmission([
        { requestId: "r", decision: "yes", scope: "forever", pathScope: "disk", manual: true },
      ]),
    ).toEqual({ requestId: "r", decision: "deny", manual: true });
  });
});

describe("what each transport receives", () => {
  test("the kernel gets the approval branch, with a person's marker beside it", () => {
    expect(
      kernelApproveParams({
        sessionId: "s",
        requestId: "r",
        decision: "approve",
        scope: "project",
        pathScope: "file",
        manual: true,
      }),
    ).toEqual({
      sessionId: "s",
      requestId: "r",
      decision: { approved: true, always: true, scope: "project", pathScope: "file" },
      manual: true,
    });
    // A one-off approval, and a range on the whole tool, remember nothing extra.
    expect(
      kernelApproveParams({ requestId: "r", decision: "approve", scope: "once", pathScope: "dir" }),
    ).toEqual({ requestId: "r", decision: { approved: true } });
    expect(
      kernelApproveParams({
        requestId: "r",
        decision: "approve",
        scope: "session",
        pathScope: "tool",
      }),
    ).toEqual({ requestId: "r", decision: { approved: true, always: true, scope: "session" } });
    expect(
      kernelApproveParams({ sessionId: "s", requestId: "r", decision: "approve", answer: "main" }),
    ).toEqual({ sessionId: "s", requestId: "r", decision: { approved: true, answer: "main" } });
    // A denial carries its reason and never a range.
    expect(
      kernelApproveParams({
        sessionId: "s",
        requestId: "r",
        decision: "deny",
        reason: "no",
        scope: "session",
      }),
    ).toEqual({ sessionId: "s", requestId: "r", decision: { approved: false, reason: "no" } });
  });

  test("an external runtime's prompt gets the same choice, marked only when a person made it", () => {
    expect(
      externalDecisionPayload({
        requestId: "external-approval-1",
        decision: "approve",
        answer: "main",
        scope: "session",
        pathScope: "dir",
        manual: true,
      }),
    ).toEqual({
      requestId: "external-approval-1",
      approved: true,
      answer: "main",
      scope: "session",
      pathScope: "dir",
      manual: true,
    });
    expect(
      externalDecisionPayload({ requestId: "external-approval-1", decision: "deny", reason: "no" }),
    ).toEqual({ requestId: "external-approval-1", approved: false, reason: "no" });
  });
});
