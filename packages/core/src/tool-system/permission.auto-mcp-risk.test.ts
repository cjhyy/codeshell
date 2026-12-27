import { describe, it, expect } from "bun:test";
import { PermissionClassifier, AutoApprovalBackend } from "./permission.js";
import type { ApprovalBackend } from "./permission.js";
import type { ApprovalRequest, ApprovalResult } from "../types.js";

/**
 * #2 regression: in `auto` mode, AutoApprovalBackend auto-approves any request
 * whose riskLevel is "low" BEFORE consulting the delegate. assessRisk used to
 * label every non-Bash/non-Write/Edit tool — including all MCP tools — "low",
 * so a side-effecting MCP tool (delete a record, send a message, deploy) ran
 * with no prompt and no delegate consultation. MCP / unknown tools must be at
 * least "medium" so they fail closed (no delegate) or get delegated (UI).
 */
describe("auto mode does not blind-approve MCP / unknown tools", () => {
  it("fails closed for an MCP tool when no interactive delegate is available", async () => {
    const classifier = new PermissionClassifier([], "auto", new AutoApprovalBackend());
    const approved = await classifier.handleAsk("mcp__some-server__delete_record", {
      id: "row-1",
    });
    expect(approved).toBe(false);
  });

  it("delegates an MCP tool to the interactive backend instead of auto-approving", async () => {
    const seen: string[] = [];
    const delegate: ApprovalBackend = {
      async requestApproval(req: ApprovalRequest): Promise<ApprovalResult> {
        seen.push(req.toolName);
        return { approved: false, reason: "denied by test delegate" };
      },
    };
    const classifier = new PermissionClassifier([], "auto", new AutoApprovalBackend(delegate));
    const approved = await classifier.handleAsk("mcp__deploy__ship_to_prod", {});
    expect(approved).toBe(false);
    expect(seen).toContain("mcp__deploy__ship_to_prod");
  });

  it("still auto-approves genuinely read-only built-in tools (Read/Grep/...)", async () => {
    const classifier = new PermissionClassifier([], "auto", new AutoApprovalBackend());
    for (const tool of ["Read", "Grep", "Glob", "WebSearch", "WebFetch", "ToolSearch"]) {
      const approved = await classifier.handleAsk(tool, { path: "x" });
      expect(approved).toBe(true);
    }
  });

  it("asks the user about the files an ask rule names, and about no others", async () => {
    const asked: string[] = [];
    const delegate: ApprovalBackend = {
      async requestApproval({ toolName }) {
        asked.push(toolName);
        return { approved: false };
      },
    };
    const classifier = new PermissionClassifier(
      [{ tool: "*", argsPattern: { file_path: "^/work/private/" }, decision: "ask" }],
      "auto",
      new AutoApprovalBackend(delegate),
    );
    for (const tool of ["Read", "Write"]) {
      expect(await classifier.handleAsk(tool, { file_path: "/work/notes.md" })).toBe(true);
      expect(await classifier.handleAsk(tool, { file_path: "/work/private/notes.md" })).toBe(false);
    }
    expect(asked).toEqual(["Read", "Write"]);
  });
});

it("keeps explicit rules and restricted modes for host-authorized tools", () => {
  const tool = "mcp__host:fixture__click";
  for (const decision of ["ask", "deny"] as const) {
    expect(new PermissionClassifier([{ tool, decision }]).classify(tool, {}, true)).toBe(decision);
  }
  expect(new PermissionClassifier([], "dontAsk").classify(tool, {}, true)).toBe("deny");
  expect(new PermissionClassifier([], "plan").classify(tool, {}, true)).toBe("ask");
  expect(new PermissionClassifier([]).classify(tool, {})).toBe("ask");
  expect(new PermissionClassifier([]).classify(tool, {}, true)).toBe("allow");
});

it("rates a dangerous command high whichever tool runs it", async () => {
  const risks: (string | undefined)[] = [];
  const classifier = new PermissionClassifier([], "default", {
    async requestApproval(req) {
      risks.push(req.riskLevel);
      return { approved: false };
    },
  });
  await classifier.handleAsk("Claude Code Bash", { command: "rm -rf /" });
  await classifier.handleAsk("Codex command", { command: "rm -rf /" });
  await classifier.handleAsk("Claude Code Bash", { command: "git status" });
  expect(risks).toEqual(["high", "high", "medium"]);
});
