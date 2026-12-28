import { describe, it, expect } from "bun:test";
import { claudeAdapter, codexAdapter } from "./agent-adapter.js";

describe("claudeAdapter.buildArgs", () => {
  it("includes core headless flags + permission mode", () => {
    const args = claudeAdapter.buildArgs({ prompt: "hi", permissionMode: "default", cwd: "/x" });
    expect(args.slice(0, 5)).toEqual(["-p", "hi", "--output-format", "stream-json", "--verbose"]);
    expect(args).toContain("--include-partial-messages");
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
  });
  it("hard-disallows Workflow (the token-burn culprit), NOT Task", () => {
    // Workflow fans out a fleet of agents — the real token sink. A single Task
    // (one sub-agent) is cheap, so it stays allowed. (Earlier we mistakenly
    // disallowed Task; corrected here.)
    const args = claudeAdapter.buildArgs({
      prompt: "hi",
      permissionMode: "bypassPermissions",
      cwd: "/x",
    });
    expect(args).toContain("--disallowedTools");
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Workflow");
    expect(args).not.toContain("Task");
  });
  it("appends a system prompt asking CC to check before running a Workflow", () => {
    const args = claudeAdapter.buildArgs({ prompt: "hi", permissionMode: "default", cwd: "/x" });
    expect(args).toContain("--append-system-prompt");
    const injected = args[args.indexOf("--append-system-prompt") + 1];
    expect(injected.toLowerCase()).toContain("workflow");
  });
  it("adds --resume <id> when resumeSessionId present", () => {
    const args = claudeAdapter.buildArgs({
      prompt: "go",
      resumeSessionId: "S1",
      permissionMode: "bypassPermissions",
      cwd: "/x",
    });
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe("S1");
    expect(args).toContain("--verbose");
  });
  it("adds --model <model> when model is explicitly provided", () => {
    const args = claudeAdapter.buildArgs({
      prompt: "go",
      model: "claude-x",
      permissionMode: "default",
      cwd: "/x",
    });
    const i = args.indexOf("--model");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("claude-x");
  });
  it("omits --model when model is not provided", () => {
    const args = claudeAdapter.buildArgs({ prompt: "go", permissionMode: "default", cwd: "/x" });
    expect(args).not.toContain("--model");
  });
  it("grants explicit directory access without importing project skills", () => {
    const args = claudeAdapter.buildArgs({
      prompt: "inspect",
      permissionMode: "default",
      cwd: "/workspace",
      additionalReadDirs: ["/logs/one", "/logs/two"],
    });
    expect(args).not.toContain("--add-dir");
    const i = args.indexOf("--settings");
    expect(i).toBeGreaterThan(-1);
    expect(JSON.parse(args[i + 1]!)).toEqual({
      permissions: { additionalDirectories: ["/logs/one", "/logs/two"] },
    });
  });
});

describe("claudeAdapter.parseResult", () => {
  it("extracts sessionId + finalText from the result line", () => {
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "S9" }),
      JSON.stringify({
        type: "assistant",
        session_id: "S9",
        message: { content: [{ type: "text", text: "PONG" }] },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "S9",
        result: "PONG",
        is_error: false,
      }),
    ];
    const r = claudeAdapter.parseResult(lines);
    expect(r.sessionId).toBe("S9");
    expect(r.finalText).toBe("PONG");
    expect(r.isError).toBe(false);
  });
  it("falls back to init session_id when no result line", () => {
    const r = claudeAdapter.parseResult([
      JSON.stringify({ type: "system", subtype: "init", session_id: "S2" }),
    ]);
    expect(r.sessionId).toBe("S2");
    expect(r.finalText).toBe("");
  });
});

describe("codexAdapter.buildArgs", () => {
  it("uses `codex exec --json` with read-only sandbox for default mode + stdin prompt marker", () => {
    const args = codexAdapter.buildArgs({ prompt: "hi", permissionMode: "default", cwd: "/x" });
    expect(args.slice(0, 4)).toEqual(["exec", "--json", "--color", "never"]);
    expect(args).toContain("--skip-git-repo-check");
    expect(args).toContain("--sandbox");
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    // prompt is fed via stdin (promptViaStdin), so the bare `-` marker is last
    // and the prompt text is NOT in argv.
    expect(args[args.length - 1]).toBe("-");
    expect(args).not.toContain("hi");
  });
  it("maps acceptEdits → workspace-write sandbox", () => {
    const args = codexAdapter.buildArgs({ prompt: "hi", permissionMode: "acceptEdits", cwd: "/x" });
    expect(args[args.indexOf("--sandbox") + 1]).toBe("workspace-write");
  });
  it("maps bypassPermissions → --dangerously-bypass-approvals-and-sandbox (no --sandbox)", () => {
    const args = codexAdapter.buildArgs({
      prompt: "hi",
      permissionMode: "bypassPermissions",
      cwd: "/x",
    });
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).not.toContain("--sandbox");
  });
  it("adds `resume <id> -` when resumeSessionId present", () => {
    const args = codexAdapter.buildArgs({
      prompt: "go",
      resumeSessionId: "T1",
      permissionMode: "default",
      cwd: "/x",
    });
    const i = args.indexOf("resume");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("T1");
    expect(args[i + 2]).toBe("-");
  });
  it("adds --model <model> before the trailing stdin marker when model is provided", () => {
    const args = codexAdapter.buildArgs({
      prompt: "go",
      model: "codex-x",
      permissionMode: "default",
      cwd: "/x",
    });
    const i = args.indexOf("--model");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("codex-x");
    expect(i).toBeLessThan(args.indexOf("-"));
  });
  it("omits --model when model is not provided", () => {
    const args = codexAdapter.buildArgs({ prompt: "go", permissionMode: "default", cwd: "/x" });
    expect(args).not.toContain("--model");
  });
  it("places --model before resume when both are provided", () => {
    const args = codexAdapter.buildArgs({
      prompt: "go",
      model: "codex-x",
      resumeSessionId: "T1",
      permissionMode: "default",
      cwd: "/x",
    });
    const modelIndex = args.indexOf("--model");
    const resumeIndex = args.indexOf("resume");
    expect(modelIndex).toBeGreaterThan(-1);
    expect(args[modelIndex + 1]).toBe("codex-x");
    expect(modelIndex).toBeLessThan(resumeIndex);
  });
  it("declares promptViaStdin so the driver feeds the prompt over stdin", () => {
    expect(codexAdapter.promptViaStdin).toBe(true);
  });
  it("adds -i image paths only when Codex image input is detected", () => {
    const args = codexAdapter.buildArgs({
      prompt: "go",
      permissionMode: "default",
      cwd: "/x",
      imagePaths: ["/x/a.png", "/x/b.jpg"],
      codexImageInputSupported: true,
    });
    expect(args).toContain("-i");
    expect(args).toContain("/x/a.png");
    expect(args).toContain("/x/b.jpg");
  });
  it("omits -i image paths when Codex image input is not detected", () => {
    const args = codexAdapter.buildArgs({
      prompt: "go",
      permissionMode: "default",
      cwd: "/x",
      imagePaths: ["/x/a.png"],
      codexImageInputSupported: false,
    });
    expect(args).not.toContain("-i");
    expect(args).not.toContain("/x/a.png");
  });
  it("does not pass Claude-only --add-dir flags to Codex", () => {
    const args = codexAdapter.buildArgs({
      prompt: "inspect",
      permissionMode: "default",
      cwd: "/workspace",
      additionalReadDirs: ["/logs"],
    });
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("/logs");
  });
  it("claude adapter ignores image paths rather than passing unknown flags", () => {
    const args = claudeAdapter.buildArgs({
      prompt: "go",
      permissionMode: "default",
      cwd: "/x",
      imagePaths: ["/x/a.png"],
      codexImageInputSupported: true,
    });
    expect(args).not.toContain("-i");
    expect(args).not.toContain("/x/a.png");
  });
});

describe("codexAdapter.parseResult", () => {
  it("extracts thread_id as sessionId and the last agent_message as finalText", () => {
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "019f-abc" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "i0", type: "command_execution", aggregated_output: "hi\n", exit_code: 0 },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "i1", type: "agent_message", text: "done" },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }),
    ];
    const r = codexAdapter.parseResult(lines);
    expect(r.sessionId).toBe("019f-abc");
    expect(r.finalText).toBe("done");
    expect(r.isError).toBe(false);
  });
  it("takes the LAST agent_message when several are emitted", () => {
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "T" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "first" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "last" } }),
    ];
    expect(codexAdapter.parseResult(lines).finalText).toBe("last");
  });
  it("flags isError on turn.failed and surfaces the failure message", () => {
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "T" }),
      JSON.stringify({ type: "turn.failed", error: { message: "model exploded" } }),
    ];
    const r = codexAdapter.parseResult(lines);
    expect(r.isError).toBe(true);
    expect(r.finalText).toContain("model exploded");
  });
  it("flags isError on a standalone error event", () => {
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "T" }),
      JSON.stringify({ type: "error", message: "boom" }),
    ];
    const r = codexAdapter.parseResult(lines);
    expect(r.isError).toBe(true);
    expect(r.finalText).toContain("boom");
  });
});

describe("codexAdapter.parseResult changed files", () => {
  const change = (status: string, ...paths: string[]) =>
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", status, changes: paths.map((path) => ({ path, kind: "add" })) },
    });

  it("lists the files of every patch that was applied, once each", () => {
    const r = codexAdapter.parseResult([
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      // Announced, not yet applied.
      JSON.stringify({
        type: "item.started",
        item: { type: "file_change", status: "in_progress", changes: [{ path: "/r/early.ts" }] },
      }),
      change("completed", "/r/a.ts", "/r/b.ts"),
      change("completed", "/r/a.ts"),
      change("failed", "/r/failed.ts"),
      change("declined", "/r/refused.ts"),
    ]);
    expect(r.changedFiles).toEqual(["/r/a.ts", "/r/b.ts"]);
  });

  it("reports nothing when no patch was applied", () => {
    const r = codexAdapter.parseResult([
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
    ]);
    expect("changedFiles" in r).toBe(false);
  });
});

describe("claudeAdapter permission routing and denial report", () => {
  it("adds the prompt tool and its MCP config, keeping the variadic --mcp-config last", () => {
    const args = claudeAdapter.buildArgs({
      prompt: "p",
      permissionMode: "acceptEdits",
      cwd: "/w",
      permissionPrompt: { mcpConfigPath: "/tmp/c.json", toolName: "mcp__s__Prompt" },
    });
    expect(args.slice(-4)).toEqual([
      "--permission-prompt-tool",
      "mcp__s__Prompt",
      "--mcp-config",
      "/tmp/c.json",
    ]);
    expect(args).not.toContain("--strict-mcp-config");
    expect(
      claudeAdapter.buildArgs({ prompt: "p", permissionMode: "default", cwd: "/w" }),
    ).not.toContain("--permission-prompt-tool");
  });

  it("reads permission_denials from the result record", () => {
    const parsed = claudeAdapter.parseResult([
      JSON.stringify({
        type: "result",
        session_id: "s",
        result: "done",
        is_error: false,
        permission_denials: [
          { tool_name: "Bash", tool_use_id: "a", tool_input: { command: "git status" } },
          { tool_name: "WebFetch" },
          { unexpected: true },
        ],
      }),
    ]);
    expect(parsed.permissionDenials).toEqual([
      { toolName: "Bash" },
      { toolName: "WebFetch" },
      { toolName: "unknown" },
    ]);
  });

  it("reports an empty list for a clean result and nothing without a result record", () => {
    expect(
      claudeAdapter.parseResult([JSON.stringify({ type: "result", session_id: "s", result: "ok" })])
        .permissionDenials,
    ).toEqual([]);
    expect(
      claudeAdapter.parseResult([JSON.stringify({ type: "system", session_id: "s" })])
        .permissionDenials,
    ).toBeUndefined();
  });
});
