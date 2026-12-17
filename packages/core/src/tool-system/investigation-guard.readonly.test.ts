import { describe, test, expect } from "bun:test";
import { InvestigationGuard } from "./investigation-guard.js";
import type { ToolCall } from "../types.js";

function readCall(): ToolCall {
  return {
    id: "t1",
    toolName: "Read",
    args: { file_path: "/repo/src/foo.ts", offset: 0 },
  };
}

describe("InvestigationGuard without registry metadata", () => {
  for (const toolName of [
    "Bash",
    "Edit",
    "Write",
    "NotebookEdit",
    "AskUserQuestion",
    "AskUserQuestionAsync",
  ]) {
    test(`${toolName} still interrupts a silent investigation`, () => {
      const guard = new InvestigationGuard();
      guard.turnEnded(1);
      guard.turnEnded(2);
      guard.preToolCheck({ id: "action", toolName, args: {} });
      expect(guard.turnEnded(3)).toBeUndefined();
    });
  }

  test("an unknown name alone is not evidence of an action", () => {
    const guard = new InvestigationGuard();
    guard.turnEnded(1);
    guard.turnEnded(2);
    guard.preToolCheck({ id: "unknown", toolName: "UnknownTool", args: {} });
    expect(guard.turnEnded(3)).toContain("3 consecutive turns of read-only investigation");
  });
});

describe("InvestigationGuard — soft-mode suppresses dedupe hard-block (read-only sessions)", () => {
  test("3rd repeated read yields no block when soft-mode is on", () => {
    const g = new InvestigationGuard();
    g.setSoftMode(true);
    let last;
    for (let i = 0; i < 3; i++) {
      last = g.preToolCheck(readCall());
    }
    expect(last?.block).toBeUndefined();
    expect(last?.prepend).toContain("has been called 3 times");
  });

  test("control: same reads WITHOUT soft-mode DO hard-block by the 3rd", () => {
    const g = new InvestigationGuard();
    let last;
    for (let i = 0; i < 3; i++) {
      last = g.preToolCheck(readCall());
    }
    expect(last?.block).toBeDefined();
  });

  test("read-only-review policy does not suggest side effects after read budget", () => {
    const g = new InvestigationGuard();
    g.setPolicy("read-only-review");
    let last;
    for (let i = 0; i < 4; i++) {
      last = g.preToolCheck({
        id: `g${i}`,
        toolName: "Grep",
        args: { pattern: `p${i}`, path: "/repo" },
      });
    }
    expect(last?.prepend).toContain("explicit read-only review");
    expect(last?.prepend).not.toContain("make a code change");
    expect(last?.prepend).not.toContain("run a command with side effects");
    expect(last?.prepend).not.toContain("ask the user");
    expect(g.preToolCheck({ id: "g5", toolName: "Grep", args: { pattern: "p5" } })).toBeUndefined();
  });

  test("read-only-review keeps the third-read reminder without blocking", () => {
    const guard = new InvestigationGuard();
    guard.setPolicy("read-only-review");
    guard.preToolCheck(readCall());
    guard.preToolCheck(readCall());
    const third = guard.preToolCheck(readCall());
    expect(third?.block).toBeUndefined();
    expect(third?.prepend).toContain("has been called 3 times");
  });

  test("read-only-review silent-turn reminder asks for status, not side effects", () => {
    const g = new InvestigationGuard();
    g.setPolicy("read-only-review");
    g.turnEnded(1);
    g.turnEnded(2);
    const reminder = g.turnEnded(3);
    expect(reminder).toContain("read-only investigation");
    expect(reminder).toContain("status update");
    expect(reminder).not.toContain("Bash");
    expect(reminder).not.toContain("side-effecting action");
    expect(reminder).not.toContain("verify at runtime");
  });
});
