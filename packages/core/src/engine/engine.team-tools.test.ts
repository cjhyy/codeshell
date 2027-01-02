import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import { createWorkOrderHost } from "../session/work-order.fixture.js";
import { installPromptPrefixGuard } from "../testing/prompt-prefix-guard.js";
import type { LLMResponse, ToolCall } from "../types.js";
import { Engine } from "./engine.js";
import type { EngineRunOptions } from "./run-types.js";

installPromptPrefixGuard({ beforeEach, afterEach });

const provider = "team-tools-test";
type Request = { tools: string; text: string; system: string };
const requests: Request[] = [];
/** The next turn calls this tool once, without looking it up first. */
let nextCall: ToolCall | undefined;

class TeamClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    if (!options.tools?.length)
      return { text: "auxiliary", toolCalls: [], stopReason: "stop", usage };
    requests.push({
      tools: JSON.stringify(options.tools),
      text: JSON.stringify(options.messages),
      system: options.systemPrompt,
    });
    const call = nextCall;
    nextCall = undefined;
    this.recordUsage(usage, options);
    return {
      text: call ? "" : "done",
      toolCalls: call ? [call] : [],
      stopReason: call ? "tool_use" : "stop",
      usage,
    };
  }
}
registerProvider(provider, TeamClient);

const dirs: string[] = [];
afterEach(() => {
  requests.length = 0;
  nextCall = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-tools-")));
  dirs.push(root);
  const engine = new Engine({
    llm: { provider, model: "team-tools", apiKey: "test" } as never,
    cwd: root,
    sessionStorageDir: join(root, "sessions"),
    settingsScope: "isolated",
    permissionMode: "bypassPermissions",
    maxTurns: 4,
  });
  (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
  const targets = ["web", "api"].map((sessionId) => ({
    sessionId,
    title: sessionId,
    workspaceRoot: root,
    workspaceProfile: sessionId,
  }));
  /** One turn; returns the requests it sent. */
  const turn = async (sessionId: string, options: EngineRunOptions = {}) => {
    const from = requests.length;
    await engine.run("继续", { sessionId, ...options });
    return requests.slice(from);
  };
  return { root, engine, targets, turn };
}

const assigned = (asked: string[] = []): EngineRunOptions => ({
  trigger: "host_message",
  teamAssignment: true,
  teamContact: async (_action, message) => {
    asked.push(message);
    return "lead says v4";
  },
});
const count = (text: string, part: string) => text.split(part).length - 1;
const TEAM = '<context-section key=\\"team-tools\\">';
const TARGETS = '<context-section key=\\"team-targets\\">';
const GONE = '<context-section-removed key=\\"team-tools\\" />';

test("an assigned member can call TeamControl without looking it up", async () => {
  const { turn } = setup();
  const asked: string[] = [];
  nextCall = {
    id: "ask",
    toolName: "CallTool",
    args: { name: "TeamControl", args: { action: "ask", message: "which API?" } },
  };
  const [first, second] = await turn("web", assigned(asked));
  expect(first!.text).toContain("### TeamControl");
  expect(first!.text).not.toContain("### SendMessageToSession");
  expect(first!.tools).not.toContain('"name":"TeamControl"');
  expect(asked).toEqual(["which API?"]);
  expect(second!.text).toContain("lead says v4");
});

test("a Session that is both a direct chat and a member has the tool only when assigned", async () => {
  const { turn } = setup();
  const [direct] = await turn("web");
  expect(direct!.text).not.toContain("TeamControl");

  // The Session already has a saved tool selection and a context snapshot.
  const [work] = await turn("web", assigned());
  expect(count(work!.text, TEAM)).toBe(1);
  expect(work!.text).toContain("### TeamControl");

  const [again] = await turn("web", assigned());
  expect(count(again!.text, TEAM)).toBe(1);

  nextCall = {
    id: "late",
    toolName: "CallTool",
    args: { name: "TeamControl", args: { action: "ask", message: "late" } },
  };
  const [after, refused] = await turn("web");
  expect(count(after!.text, GONE)).toBe(1);
  expect(refused!.text).toContain("Tool TeamControl is not available");

  const [back] = await turn("web", assigned());
  expect(count(back!.text, TEAM)).toBe(2);

  // The tools field never moved. The turn's own brief ends the system prompt;
  // everything before it stayed too.
  const beforeBrief = (system: string) => system.split("\n\n# Session Brief")[0];
  for (const request of [work, again, after, back]) {
    expect(request!.tools).toBe(direct!.tools);
    expect(beforeBrief(request!.system)).toBe(beforeBrief(direct!.system));
  }
});

/** A Session whose saved plan makes it the lead of "web" and "api". */
function createLead({ engine, root }: ReturnType<typeof setup>) {
  const host = createWorkOrderHost({ members: ["web", "api"], leadOnly: true });
  const sent: string[] = [];
  engine.setSessionMessageRouter(async (input) => {
    sent.push(input.target.sessionId);
    return { messageId: input.workOrder?.order.messageId ?? "m", status: "queued" };
  }, host.port);
  const manager = engine.getSessionManager();
  const { state } = manager.create(root, "team-tools", provider, "lead");
  manager.saveStateOrUpdateFields(state, {
    sessionMessagePlan: {
      teamId: "team.example",
      members: ["web", "api"],
      group: {
        name: "Release",
        leadOnly: true,
        roster: ["lead", "web", "api"].map((name) => ({ profileName: name, label: name })),
      },
    },
  });
  return sent;
}

test("a lead whose targets change each turn is told only the targets again", async () => {
  const s = setup();
  createLead(s);
  const [web, api] = s.targets;
  const line = (id: string) => `- ${id}: ${id}; digital human: ${id}`;
  let text = "";
  const turns = [[web!], [api!], [web!, api!], [web!, api!], [web!]];
  for (const [index, sessionMessageTargets] of turns.entries()) {
    const [request] = await s.turn("lead", { sessionMessageTargets });
    text = request!.text;
    expect(count(text, "### SendMessageToSession")).toBe(1);
    // The latest list names this turn's targets and no one else.
    const latest = text.slice(text.lastIndexOf(TARGETS)).split("</context-section>")[0]!;
    for (const target of s.targets)
      expect(latest.includes(line(target.sessionId))).toBe(sessionMessageTargets.includes(target));
    // The repeated fourth turn adds nothing.
    expect(count(text, TARGETS)).toBe([1, 2, 3, 3, 4][index]!);
  }
  expect(count(text, TEAM)).toBe(1);
  expect(count(text, "### TeamControl")).toBe(1);
  expect(text).not.toContain(GONE);
});

test("a lead has its team tools on a user turn, an ordinary Session with targets does not", async () => {
  const s = setup();
  const { targets, turn } = s;
  const sent = createLead(s);
  nextCall = {
    id: "dispatch",
    toolName: "CallTool",
    args: {
      name: "SendMessageToSession",
      args: { target_session_id: "web", message: "build the page" },
    },
  };
  const [lead] = await turn("lead", { sessionMessageTargets: targets });
  expect(lead!.text).toContain("### TeamControl");
  expect(lead!.text).toContain("### SendMessageToSession");
  expect(sent).toEqual(["web"]);

  // A wake keeps the role, so what the lead was told still stands.
  const [wake] = await turn("lead", {
    injected: true,
    trigger: "background_wake",
    teamWake: {
      progress: { blocked: false, finished: 0, total: 0, pending: [], unassigned: 0 },
      targets,
    },
  });
  expect(count(wake!.text, TEAM)).toBe(1);
  expect(wake!.text).not.toContain(GONE);

  const [ordinary] = await turn("ordinary", { sessionMessageTargets: targets });
  expect(ordinary!.text).not.toContain("team-tools");
  expect(ordinary!.text).not.toContain("### SendMessageToSession");
  expect(lead!.tools).toBe(ordinary!.tools);
});
