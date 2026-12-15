import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateWorkspaceProfile } from "../profile/activation.js";
import {
  deleteWorkspaceProfile,
  saveWorkspaceProfile,
  workspaceProfileDir,
} from "../profile/store.js";
import { setLogsDir } from "../logging/logger.js";
import { MemoryManager } from "../session/memory.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, ToolCall } from "../types.js";
import { SettingsManager } from "../settings/manager.js";
import { bindSource } from "../sources/binding.js";
import { saveSourceDefinition } from "../sources/catalog.js";
import { Engine } from "./engine.js";
import type { EngineRunOptions } from "./run-types.js";
import { initialToolsFixtureModule } from "./initial-tools-preset.fixture.js";

const provider = "workspace-profile-session-test";
const prompts: string[] = [];
const requests: Pick<CreateMessageOptions, "systemPrompt" | "messages">[] = [];
const auxiliaryProfileWires: string[] = [];
const dirs: string[] = [];
const memoryToolScenarios = new Map<string, number>();
const childRequests: { main: boolean; wire: string }[] = [];
let nextChildTool: ToolCall | undefined;
let nextChildSkill: { prompt: string; tool: ToolCall } | undefined;

class ProfileSessionClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    if (this.model === "profile-child-fixture") {
      childRequests.push({
        main: !!options.requestBoundaryId,
        wire: JSON.stringify([options.systemPrompt, options.messages, options.tools]),
      });
      const childSkill =
        nextChildSkill &&
        options.messages.some(
          ({ role, content }) => role === "user" && content === nextChildSkill?.prompt,
        )
          ? nextChildSkill.tool
          : undefined;
      const tool = nextChildTool ?? childSkill;
      if (
        options.requestBoundaryId &&
        tool &&
        options.tools?.some(({ name }) => name === tool.toolName)
      ) {
        if (tool === childSkill) nextChildSkill = undefined;
        else nextChildTool = undefined;
        return {
          text: "",
          toolCalls: [tool],
          stopReason: "tool_use",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      }
    }
    prompts.push(options.systemPrompt);
    if (this.model === "profile-choice-fixture") {
      const request = { systemPrompt: options.systemPrompt, messages: options.messages };
      if (options.requestBoundaryId) requests.push(structuredClone(request));
      else auxiliaryProfileWires.push(JSON.stringify(request));
    }
    if ((options.tools?.length ?? 0) > 0 && memoryToolScenarios.has(this.model)) {
      const call = memoryToolScenarios.get(this.model) ?? 0;
      memoryToolScenarios.set(this.model, call + 1);
      if (call === 0) {
        expect(options.tools?.map((tool) => tool.name)).toContain("ToolSearch");
        expect(options.tools?.map((tool) => tool.name)).not.toContain("MemorySave");
        const response: LLMResponse = {
          text: "",
          toolCalls: [
            {
              id: "load-profile-memory",
              toolName: "ToolSearch",
              args: { query: "select:MemorySave" },
            },
          ],
          stopReason: "tool_use",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
        this.recordUsage(response.usage!, options);
        return response;
      }
      if (call === 1) {
        expect(options.tools?.map((tool) => tool.name)).not.toContain("MemorySave");
        expect(options.tools?.map((tool) => tool.name)).toContain("CallTool");
        expect(JSON.stringify(options.messages)).toContain("profile");
        expect(JSON.stringify(options.messages)).toContain("inputSchema");
        const response: LLMResponse = {
          text: "",
          toolCalls: [
            {
              id: "save-profile-memory",
              toolName: "CallTool",
              args: {
                name: "MemorySave",
                args: {
                  scope: "user",
                  location: "profile",
                  name: "profile-tool-wiring",
                  description: "Profile memory ToolContext wiring",
                  type: "project",
                  content: "This memory belongs to the active digital human.",
                },
              },
            },
          ],
          stopReason: "tool_use",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
        this.recordUsage(response.usage!, options);
        return response;
      }
    }
    const response: LLMResponse = {
      text: "ok",
      toolCalls: [],
      stopReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
    this.recordUsage(response.usage!, options);
    return response;
  }
}

registerProvider(provider, ProfileSessionClient);

// The preload pins its own log sink independently of CODE_SHELL_HOME. Keep
// real logging, but don't reopen the growing log from all preceding Engines.
let previousLogs: string | null;
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.CODE_SHELL_HOME;
  const logs = mkdtempSync(join(tmpdir(), "cs-profile-logs-"));
  dirs.push(logs);
  previousLogs = setLogsDir(logs);
});

afterEach(() => {
  setLogsDir(previousLogs);
  prompts.length = 0;
  requests.length = 0;
  auxiliaryProfileWires.length = 0;
  childRequests.length = 0;
  nextChildTool = undefined;
  nextChildSkill = undefined;
  memoryToolScenarios.clear();
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function nativeChildFixture(defaultProfile?: string, kind: EngineRunOptions["kind"] = "work") {
  const root = mkdtempSync(join(tmpdir(), "cs-profile-native-child-"));
  dirs.push(root);
  process.env.CODE_SHELL_HOME = join(root, "home");
  writeFileSync(join(root, "CODESHELL.md"), "CHILD_PROJECT_RULE");
  for (const name of ["amber", "jade"]) {
    saveWorkspaceProfile({
      name,
      label: name,
      basePreset: "general",
      mainInstruction: `CHILD_ROLE_${name}`,
      portableMemory: true,
      skills: [`${name}-cue`],
    });
    new MemoryManager({ baseDir: workspaceProfileDir(name) }).save({
      name: `child-memory-${name}`,
      type: "user",
      content: name,
      description: name,
    });
  }
  for (const skill of ["amber-cue", "jade-cue", "blocked-cue", "public-cue"]) {
    const dir = join(root, ".code-shell", "skills", skill);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${skill}\ndescription: ${skill}\n---\nFIXTURE_BODY_${skill}\n`,
    );
  }
  const settings = new SettingsManager(root, "project");
  settings.saveProjectSetting("disabledSkills", ["amber-cue", "jade-cue"], root);
  settings.saveProjectSetting("capabilityOverrides", { skills: { "blocked-cue": "off" } }, root);
  if (defaultProfile) activateWorkspaceProfile(settings, defaultProfile, root);
  const engine = new Engine({
    cwd: root,
    settingsScope: "project",
    headless: true,
    sessionStorageDir: join(root, "sessions"),
    llm: { provider, model: "profile-child-fixture", apiKey: "synthetic" } as never,
    modules: [initialToolsFixtureModule(["Agent", "AgentSendInput", "Skill"])],
    behaviorProfiles:
      kind === "work"
        ? undefined
        : [
            {
              id: "fixture-owner",
              activateForSessionKinds: [kind],
              transcriptReplay: "after-archive",
            },
          ],
  });
  (engine as any).hooks.clear();
  const run = (
    sessionId: string,
    task: string,
    toolName: string,
    args: Record<string, unknown>,
    profile?: EngineRunOptions["profileChoice"],
  ) => {
    nextChildTool = { id: task, toolName, args };
    return engine.run(task, { sessionId, sandboxMode: "off", profileChoice: profile, kind });
  };
  return { engine, run, root, settings };
}

describe("session-bound workspace profile", () => {
  test.each([
    ["work", "amber", undefined],
    ["work", "amber", { kind: "none" }],
    ["extension.inbox", "amber", undefined],
    ["extension.scope-fixture", undefined, undefined],
  ] as const)(
    "enforces project Skill reads in an Agent of %s with default %s and choice %j",
    async (kind, profile, choice) => {
      const { engine, run } = nativeChildFixture(profile, kind);
      try {
        for (const skill of ["blocked-cue", "public-cue"]) {
          const prompt = `CHILD_READ_${skill.toUpperCase()}`;
          nextChildSkill = {
            prompt,
            tool: { id: "read-fixture", toolName: "Skill", args: { skill } },
          };
          const from = childRequests.length;
          await run(
            `owner-${skill}`,
            `PARENT_LAUNCH_${skill}`,
            "Agent",
            {
              description: "read a local text fixture",
              prompt,
              max_turns: 3,
            },
            choice,
          );
          expect(nextChildSkill).toBeUndefined();
          const child = childRequests
            .slice(from)
            .filter(
              ({ main, wire }) =>
                main &&
                JSON.parse(wire)[1].some(
                  (message: { content: unknown }) => message.content === prompt,
                ),
            );
          expect(child).toHaveLength(2);
          expect(child[0]!.wire).toContain("CHILD_PROJECT_RULE");
          expect(child[0]!.wire).toContain("public-cue");
          expect(child[0]!.wire).not.toContain("blocked-cue");
          expect(child[0]!.wire.includes("CHILD_ROLE_amber")).toBe(!!profile && !choice);
          expect(child[0]!.wire.includes("child-memory-amber")).toBe(!!profile && !choice);
          if (skill === "blocked-cue") {
            expect(child[1]!.wire).toContain("is disabled");
            expect(child[1]!.wire).not.toContain("FIXTURE_BODY_blocked-cue");
          } else {
            expect(child[1]!.wire).toContain("FIXTURE_BODY_public-cue");
          }
        }
      } finally {
        await engine.dispose();
      }
    },
  );

  test("checks the actual default before resuming a registered kind's Agent", async () => {
    const kind = "extension.inbox";
    const { engine, run, root, settings } = nativeChildFixture("jade", kind);
    const manager = engine.getSessionManager();
    const sessionId = "registered-owner";
    const send = (step: string, child?: string) => {
      const prompt = `REGISTERED_CHILD_${step}`;
      return child
        ? run(sessionId, `PARENT_${step}`, "AgentSendInput", { agent_id: child, prompt })
        : run(sessionId, `PARENT_${step}`, "Agent", {
            description: "local Agent",
            prompt,
            max_turns: 2,
          });
    };
    const wire = (step: string) =>
      childRequests.find(
        ({ main, wire }) =>
          main &&
          JSON.parse(wire)[1].some(
            (message: { content: unknown }) => message.content === `REGISTERED_CHILD_${step}`,
          ),
      )?.wire;
    try {
      await expect(
        engine.run("forbidden selection", {
          sessionId: "forbidden-choice",
          kind,
          profileChoice: { kind: "none" },
        }),
      ).rejects.toThrow(/cannot bind a workspace profile/);
      expect(manager.exists("forbidden-choice")).toBe(false);
      await send("first");
      const old = manager.list().find((row) => row.parentSessionId === sessionId)!.sessionId;
      await send("resume", old);
      expect(wire("first")).toContain("CHILD_ROLE_jade");
      expect(wire("resume")).toContain("child-memory-jade");
      const snapshot = () => {
        const { transcript } = manager.resume(old);
        return [readFileSync(transcript.getFilePath(), "utf8"), manager.readSessionState(old)];
      };
      const before = snapshot();
      activateWorkspaceProfile(settings, "amber", root);
      await send("denied", old);
      expect(wire("denied")).toBeUndefined();
      expect(snapshot()).toEqual(before);
      expect(childRequests.some(({ wire }) => wire.includes("parent workspace profile"))).toBe(
        true,
      );
      await send("fresh");
      expect(wire("fresh")).toContain("CHILD_ROLE_amber");
      expect(wire("fresh")).toContain("child-memory-amber");
      expect(wire("fresh")).not.toMatch(/CHILD_ROLE_jade|child-memory-jade|blocked-cue/);
      expect(manager.readSessionProfileChoice(sessionId)).toBeUndefined();
    } finally {
      await engine.dispose();
    }
  });

  test("native Agent starts and resumes inside the parent's profile and skill scope", async () => {
    const { engine, run } = nativeChildFixture("amber");
    const inspect = (marker: string, name?: string) => {
      const call = childRequests.find((item) => item.main && item.wire.includes(marker));
      expect(call).toBeDefined();
      const wire = call!.wire;
      expect(wire).toContain("CHILD_PROJECT_RULE");
      expect(wire).toContain("public-cue");
      expect(wire).not.toContain("blocked-cue");
      expect(wire).not.toContain("CHILD_ROLE_amber");
      expect(wire).not.toContain("child-memory-amber");
      expect(wire).not.toContain("amber-cue");
      expect(wire.includes("CHILD_ROLE_jade")).toBe(name === "jade");
      expect(wire.includes("child-memory-jade")).toBe(name === "jade");
      expect(wire.includes("jade-cue")).toBe(name === "jade");
    };
    try {
      const manager = engine.getSessionManager();
      await run(
        "parent-none",
        "start-none",
        "Agent",
        { description: "synthetic local child", prompt: "FIRST_CHILD_NONE", max_turns: 2 },
        { kind: "none" },
      );
      inspect("FIRST_CHILD_NONE");
      const child = manager.list(20).find((row) => row.parentSessionId === "parent-none")!;
      expect(manager.readSessionProfileChoice(child.sessionId)).toEqual({ kind: "none" });
      const followUpFrom = childRequests.length;
      await run("parent-none", "continue-none", "AgentSendInput", {
        agent_id: child.sessionId,
        prompt: "FOLLOWUP_CHILD_NONE",
      });
      expect(
        childRequests
          .slice(followUpFrom)
          .some((call) => call.main && call.wire.includes("FOLLOWUP_CHILD_NONE")),
      ).toBe(true);
      inspect("FOLLOWUP_CHILD_NONE");
      await run(
        "parent-jade",
        "start-jade",
        "Agent",
        { description: "synthetic local child", prompt: "FIRST_CHILD_JADE", max_turns: 2 },
        { kind: "profile", name: "jade" },
      );
      inspect("FIRST_CHILD_JADE", "jade");
      manager.setSessionWorkspaceProfile(child.sessionId, "jade");
      const deniedFrom = childRequests.length;
      await run("parent-none", "deny-child", "AgentSendInput", {
        agent_id: child.sessionId,
        prompt: "DENIED_CHILD_INPUT",
      });
      expect(
        childRequests
          .slice(deniedFrom)
          .filter(
            (call) =>
              call.main &&
              call.wire.includes("DENIED_CHILD_INPUT") &&
              !call.wire.includes("deny-child"),
          ),
      ).toEqual([]);
      expect(
        manager
          .resume(child.sessionId)
          .transcript.getEvents("message")
          .some((event) => JSON.stringify(event.data).includes("DENIED_CHILD_INPUT")),
      ).toBe(false);
      expect(JSON.stringify(childRequests.slice(deniedFrom))).toContain("parent workspace profile");
      for (const { wire } of childRequests.filter((call) => !call.main)) {
        expect(wire).not.toMatch(/CHILD_ROLE_|child-memory-|(?:amber|jade|blocked)-cue/);
      }
    } finally {
      await engine.dispose();
    }
  });

  test.each(["implicit", "inherit"] as const)(
    "preserves project skill restrictions on native Agent start and resume with %s and no default",
    async (mode) => {
      const { engine, run } = nativeChildFixture();
      const sessionId = "neutral-parent";
      const lookup = (marker: string) =>
        childRequests.find(
          ({ main, wire }) => main && wire.includes(marker) && !wire.includes("PARENT_INPUT_"),
        )?.wire;
      try {
        await run(
          sessionId,
          "PARENT_INPUT_FIRST",
          "Agent",
          {
            description: "local agent",
            prompt: "NEUTRAL_CHILD_FIRST",
            max_turns: 2,
          },
          mode === "inherit" ? { kind: "inherit" } : undefined,
        );
        const manager = engine.getSessionManager();
        const child = manager.list().find((row) => row.parentSessionId === sessionId)!;
        expect(manager.readSessionProfileChoice(child.sessionId)).toEqual(
          mode === "inherit" ? { kind: "inherit" } : undefined,
        );
        await run(sessionId, "PARENT_INPUT_SECOND", "AgentSendInput", {
          agent_id: child.sessionId,
          prompt: "NEUTRAL_CHILD_SECOND",
        });
        for (const marker of ["NEUTRAL_CHILD_FIRST", "NEUTRAL_CHILD_SECOND"]) {
          const wire = lookup(marker);
          expect(wire).toContain("CHILD_PROJECT_RULE");
          expect(wire).toContain("public-cue");
          expect(wire).not.toMatch(/CHILD_ROLE_|child-memory-|(?:amber|jade|blocked)-cue/);
        }
      } finally {
        await engine.dispose();
      }
    },
  );

  test.each(["inherit", "clear", "unset", "none", "default-change"] as const)(
    "rejects the old Agent when its parent's resolved profile changes by %s",
    async (mode) => {
      const { engine, run, root, settings } = nativeChildFixture(
        mode === "default-change" ? "jade" : undefined,
      );
      const sessionId = "released-parent";
      const manager = engine.getSessionManager();
      const childRows = (id: string) => manager.resume(id).transcript.getEvents();
      const actualChild = (marker: string, parentTask: string) =>
        childRequests.find(
          ({ main, wire }) => main && wire.includes(marker) && !wire.includes(parentTask),
        )?.wire;
      try {
        await run(
          sessionId,
          "PARENT_INPUT_START",
          "Agent",
          {
            description: "local agent",
            prompt: "OLD_CHILD_FIRST",
            max_turns: 2,
          },
          mode === "default-change" ? undefined : { kind: "profile", name: "jade" },
        );
        const child = manager.list().find((row) => row.parentSessionId === sessionId)!;
        await run(sessionId, "PARENT_INPUT_SAME", "AgentSendInput", {
          agent_id: child.sessionId,
          prompt: "OLD_CHILD_SAME",
        });
        for (const [marker, parentTask] of [
          ["OLD_CHILD_FIRST", "PARENT_INPUT_START"],
          ["OLD_CHILD_SAME", "PARENT_INPUT_SAME"],
        ]) {
          expect(actualChild(marker, parentTask)).toContain("CHILD_ROLE_jade");
          expect(actualChild(marker, parentTask)).toContain("child-memory-jade");
        }
        const before = JSON.stringify(childRows(child.sessionId));
        if (mode === "clear")
          expect(manager.clearSessionWorkspaceProfile(sessionId, "jade")).toBe(true);
        if (mode === "unset") manager.setSessionWorkspaceProfile(sessionId, undefined);
        if (mode === "default-change") activateWorkspaceProfile(settings, "amber", root);
        const choice = mode === "inherit" || mode === "none" ? { kind: mode } : undefined;
        await run(
          sessionId,
          "PARENT_INPUT_CHANGED",
          "AgentSendInput",
          {
            agent_id: child.sessionId,
            prompt: "DENIED_OLD_CHILD",
          },
          choice,
        );
        expect(actualChild("DENIED_OLD_CHILD", "PARENT_INPUT_CHANGED")).toBeUndefined();
        expect(JSON.stringify(childRows(child.sessionId))).toBe(before);
        expect(childRequests.some(({ wire }) => wire.includes("parent workspace profile"))).toBe(
          true,
        );
        await run(sessionId, "PARENT_INPUT_NEW", "Agent", {
          description: "new local agent",
          prompt: "NEW_CHILD_INPUT",
          max_turns: 2,
        });
        const wire = actualChild("NEW_CHILD_INPUT", "PARENT_INPUT_NEW");
        expect(wire).toContain("CHILD_PROJECT_RULE");
        expect(wire).toContain("public-cue");
        expect(wire).not.toMatch(/CHILD_ROLE_jade|child-memory-jade|jade-cue|blocked-cue/);
        expect(wire!.includes("CHILD_ROLE_amber")).toBe(mode === "default-change");
        expect(wire!.includes("child-memory-amber")).toBe(mode === "default-change");
        expect(manager.list().filter((row) => row.parentSessionId === sessionId)).toHaveLength(2);
      } finally {
        await engine.dispose();
      }
    },
  );

  test("replays the latest history and scope when two engines alternate on one Session", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-profile-alternate-"));
    dirs.push(root);
    process.env.CODE_SHELL_HOME = join(root, "home");
    writeFileSync(join(root, "CODESHELL.md"), "ALTERNATE_PROJECT_RULE");
    saveSourceDefinition({
      id: "alternating-source",
      label: "Alternating source",
      kind: "mock",
      adapterConfig: {},
      enabled: true,
    });
    const settings = new SettingsManager(root, "project");
    bindSource(settings, root, {
      sourceId: "alternating-source",
      scopes: ["common-area", "jade-area"],
      readPolicy: "ask",
    });
    for (const name of ["jade", "amber"]) {
      saveWorkspaceProfile({
        name,
        label: name,
        basePreset: "general",
        portableMemory: true,
        mainInstruction: `ALTERNATE_ROLE_${name}`,
        skills: [`${name}-alternate-skill`],
        sourceAccess:
          name === "amber"
            ? [{ sourceId: "alternating-source", scopes: ["common-area"], readPolicy: "deny" }]
            : undefined,
      });
      new MemoryManager({ baseDir: workspaceProfileDir(name) }).save({
        name: `${name}-alternate-memory`,
        description: name,
        type: "user",
        content: name,
      });
      const skill = `${name}-alternate-skill`;
      const dir = join(root, ".code-shell", "skills", skill);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${skill}\ndescription: ${skill}\n---\n`);
    }
    settings.saveProjectSetting(
      "disabledSkills",
      ["jade-alternate-skill", "amber-alternate-skill"],
      root,
    );
    activateWorkspaceProfile(settings, "amber", root);
    const engine = () => {
      const instance = new Engine({
        cwd: root,
        settingsScope: "project",
        sessionStorageDir: join(root, "sessions"),
        llm: { provider, model: "profile-choice-fixture", apiKey: "synthetic" } as never,
      });
      (instance as any).hooks.clear();
      return instance;
    };
    const a = engine(),
      b = engine();
    try {
      for (const choice of [
        undefined,
        { kind: "none" } as const,
        { kind: "profile", name: "amber" } as const,
      ]) {
        const sessionId = `alternating-${choice?.kind ?? "omitted"}`;
        await a.run(`first-${sessionId}`, {
          sessionId,
          sandboxMode: "off",
          workspaceProfile: "jade",
        });
        await b.run(`second-${sessionId}`, {
          sessionId,
          sandboxMode: "off",
          profileChoice: choice ?? { kind: "none" },
        });
        const check = () => {
          const wire = JSON.stringify(requests.at(-1));
          expect(wire).not.toContain("ALTERNATE_ROLE_jade");
          expect(wire).not.toContain("jade-alternate-memory");
          expect(wire).not.toContain("jade-alternate-skill");
          expect(wire).not.toContain("jade-area");
          expect(wire).toContain("common-area");
          expect(wire).toContain("ALTERNATE_PROJECT_RULE");
        };
        check();
        await a.run(`third-${sessionId}`, { sessionId, sandboxMode: "off", profileChoice: choice });
        check();
        const wire = JSON.stringify(requests.at(-1));
        expect(wire.indexOf(`first-${sessionId}`)).toBeGreaterThanOrEqual(0);
        expect(wire.indexOf(`second-${sessionId}`)).toBeGreaterThan(
          wire.indexOf(`first-${sessionId}`),
        );
        expect(wire.indexOf(`third-${sessionId}`)).toBeGreaterThan(
          wire.indexOf(`second-${sessionId}`),
        );
        await b.run(`fourth-${sessionId}`, {
          sessionId,
          sandboxMode: "off",
          workspaceProfile: "jade",
        });
        expect(JSON.stringify(requests.at(-1))).toContain(`third-${sessionId}`);
        expect(JSON.stringify(requests.at(-1))).toContain("ALTERNATE_ROLE_jade");
      }
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  test("isolates native choices in first, second and cold rounds while keeping project rules", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-native-profile-choice-"));
    console.log(
      "profile-choice-fixture-start",
      JSON.stringify({ program: process.execPath, provider }),
    );
    dirs.push(root);
    const home = join(root, "home");
    process.env.CODE_SHELL_HOME = home;
    const projects = { defaulted: join(root, "defaulted"), plain: join(root, "plain") };
    const entries = ["researcher", "designer"] as const;
    saveSourceDefinition({
      id: "profile-choice-source",
      label: "Synthetic bound source",
      kind: "mock",
      adapterConfig: {},
      enabled: true,
    });
    const saveMemory = (memory: MemoryManager, name: string) =>
      memory.save({ name, description: `Synthetic ${name}`, type: "user", content: name });
    saveMemory(new MemoryManager(), "shared-memory-marker");
    for (const name of entries) {
      saveWorkspaceProfile({
        name,
        label: name,
        basePreset: "general",
        skills: [`${name}-skill`],
        mainInstruction: `SYNTHETIC_${name.toUpperCase()}_INSTRUCTION`,
        portableMemory: true,
        sourceAccess:
          name === "researcher"
            ? [
                {
                  sourceId: "profile-choice-source",
                  scopes: ["scope-shared"],
                  readPolicy: "deny",
                },
              ]
            : undefined,
      });
      saveMemory(
        new MemoryManager({ baseDir: workspaceProfileDir(name) }),
        `${name}-memory-marker`,
      );
    }
    for (const [project, cwd] of Object.entries(projects)) {
      mkdirSync(cwd);
      writeFileSync(join(cwd, "CODESHELL.md"), `SYNTHETIC_PROJECT_RULE_${project}\n`);
      saveMemory(new MemoryManager({ projectDir: cwd }), `${project}-memory-marker`);
      for (const skill of ["researcher-skill", "designer-skill", "direct-denied-skill"]) {
        const path = join(cwd, ".code-shell", "skills", skill);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, "SKILL.md"), `---\nname: ${skill}\ndescription: ${skill}\n---\n`);
      }
      const settings = new SettingsManager(cwd, "full");
      bindSource(settings, cwd, {
        sourceId: "profile-choice-source",
        scopes: ["scope-shared", `scope-only-${project}`],
        readPolicy: "ask",
      });
      settings.saveProjectSetting("disabledSkills", ["researcher-skill", "designer-skill"], cwd);
      settings.saveProjectSetting(
        "capabilityOverrides",
        { skills: { "direct-denied-skill": "off" } },
        cwd,
      );
      if (project === "defaulted") activateWorkspaceProfile(settings, "researcher", cwd);
    }
    const storage = join(root, "sessions");
    const makeEngine = (cwd: string) => {
      const engine = new Engine({
        llm: { provider, model: "profile-choice-fixture", apiKey: "synthetic" } as never,
        cwd,
        sessionStorageDir: storage,
        settingsScope: "project",
        behaviorProfiles: [{ id: "profile-disabled", disableWorkspaceProfile: true }],
        maxTurns: 3,
      });
      (engine as any).hooks.clear();
      return engine;
    };
    const observe = async (
      engine: Engine,
      project: keyof typeof projects,
      sessionId: string,
      phase: string,
      expected?: (typeof entries)[number],
      options?: EngineRunOptions,
      expectedSkill = expected,
    ) => {
      const before = requests.length;
      const result = await engine.run(`${sessionId} ${phase}`, {
        sessionId,
        sandboxMode: "off",
        ...options,
      });
      expect(result.reason).toBe("completed");
      expect(result.sessionId).toBe(sessionId);
      expect(requests).toHaveLength(before + 1);
      const request = requests[before]!;
      const wire = JSON.stringify([request.systemPrompt, request.messages]);
      expect(wire).toContain(`SYNTHETIC_PROJECT_RULE_${project}`);
      expect(wire).toContain(`location=\\"project\\" type=\\"user\\"] ${project}-memory-marker`);
      expect(wire).toContain('location=\\"global\\" type=\\"user\\"] shared-memory-marker');
      expect(wire).not.toContain("direct-denied-skill");
      if (
        project === "defaulted" &&
        expected !== "designer" &&
        phase !== "legacy-missing-default"
      ) {
        expect(wire).toContain("Synthetic bound source (mock, ok): scope-shared");
        expect(wire).not.toContain("scope-only-defaulted");
      }
      expect(wire).not.toContain(`scope-only-${project === "defaulted" ? "plain" : "defaulted"}`);
      const markers = entries.map((name) => ({
        name,
        instruction: wire.includes(`SYNTHETIC_${name.toUpperCase()}_INSTRUCTION`),
        memory: wire.includes(`location=\\"profile\\" type=\\"user\\"] ${name}-memory-marker`),
        skill: wire.includes(`${name}-skill`),
      }));
      console.log(
        "profile-choice-model-request",
        JSON.stringify({
          provider,
          model: "profile-choice-fixture",
          sessionId,
          project,
          phase,
          projectRule: `SYNTHETIC_PROJECT_RULE_${project}`,
          commonMemory: [`project/${project}-memory-marker`, "global/shared-memory-marker"],
          markers,
          wireSha256: createHash("sha256").update(wire).digest("hex"),
        }),
      );
      expect(markers).toEqual(
        entries.map((name) => ({
          name,
          instruction: expected === name,
          memory: expected === name,
          skill: expectedSkill === name,
        })),
      );
      if (phase === "cold") expect(wire).toContain(`${sessionId} first`);
      return result;
    };
    const scenarios = [
      { id: "legacy-default", project: "defaulted", expected: "researcher", options: {} },
      {
        id: "inherited",
        project: "defaulted",
        expected: "researcher",
        options: { profileChoice: { kind: "inherit" } },
      },
      { id: "no-human", project: "defaulted", options: { profileChoice: { kind: "none" } } },
      {
        id: "switched",
        project: "defaulted",
        expected: "designer",
        options: { profileChoice: { kind: "profile", name: "designer" } },
      },
      { id: "plain-inherited", project: "plain", options: {} },
      {
        id: "plain-explicit-inherit",
        project: "plain",
        options: { profileChoice: { kind: "inherit" } },
      },
      { id: "plain-no-human", project: "plain", options: { profileChoice: { kind: "none" } } },
      {
        id: "plain-named",
        project: "plain",
        expected: "designer",
        options: { profileChoice: { kind: "profile", name: "designer" } },
      },
    ] as const;

    for (const [project, cwd] of Object.entries(projects) as [keyof typeof projects, string][]) {
      let engine = makeEngine(cwd);
      try {
        for (const scenario of scenarios.filter((item) => item.project === project)) {
          const expected = "expected" in scenario ? scenario.expected : undefined;
          await observe(engine, project, scenario.id, "first", expected, scenario.options);
          await observe(engine, project, scenario.id, "second", expected);
        }
        await engine.dispose();
        engine = makeEngine(cwd);
        for (const scenario of scenarios.filter((item) => item.project === project)) {
          const expected = "expected" in scenario ? scenario.expected : undefined;
          await observe(engine, project, scenario.id, "cold", expected);
          expect(engine.getSessionManager().readSessionState(scenario.id)?.profileChoice).toEqual(
            "profileChoice" in scenario.options ? scenario.options.profileChoice : undefined,
          );
        }
        if (project !== "defaulted") continue;
        await observe(engine, project, "switched", "named-to-none", undefined, {
          profileChoice: { kind: "none" },
        });
        await engine.dispose();
        engine = makeEngine(cwd);
        await observe(engine, project, "switched", "none-kept", undefined, {
          profileChoice: undefined,
        });
        await observe(engine, project, "switched", "clear-to-inherit", "researcher", {
          profileChoice: { kind: "inherit" },
        });
        const events = engine.getSessionManager().resume("switched").transcript.getEvents();
        expect(
          events
            .filter(
              (event) =>
                event.type === "message" && event.data.role === "user" && !event.data.injected,
            )
            .map((event) => event.data.content),
        ).toEqual(
          ["first", "second", "cold", "named-to-none", "none-kept", "clear-to-inherit"].map(
            (phase) => `switched ${phase}`,
          ),
        );
      } finally {
        await engine.dispose();
      }
    }

    const engine = makeEngine(projects.defaulted);
    try {
      const before = requests.length;
      await expect(
        engine.run("cannot use named profile in this behavior", {
          sessionId: "unsupported",
          behaviorMode: "profile-disabled",
          profileChoice: { kind: "profile", name: "designer" },
        }),
      ).rejects.toThrow(/cannot use the selected workspace profile/);
      expect(engine.getSessionManager().exists("unsupported")).toBe(false);
      const statePath = join(storage, "plain-named", "state.json");
      const persisted = readFileSync(statePath, "utf8");
      expect(deleteWorkspaceProfile("designer")).toBe(true);
      await expect(
        engine.run("persisted unavailable", { sessionId: "plain-named" }),
      ).rejects.toThrow(/designer.*unavailable/);
      expect(readFileSync(statePath, "utf8")).toBe(persisted);
      await expect(
        engine.run("bad explicit kind", {
          sessionId: "legacy-default",
          profileChoice: { kind: "unrecognized" } as never,
        }),
      ).rejects.toThrow(/invalid.*profile choice/i);
      await expect(
        engine.run("new unavailable", {
          sessionId: "unavailable-new",
          profileChoice: { kind: "profile", name: "designer" },
        }),
      ).rejects.toThrow(/designer.*unavailable/);
      expect(engine.getSessionManager().exists("unavailable-new")).toBe(false);
      expect(deleteWorkspaceProfile("researcher")).toBe(true);
      await expect(
        engine.run("cannot inherit a missing default", {
          sessionId: "inherited",
        }),
      ).rejects.toThrow(/researcher.*unavailable/);
      expect(requests).toHaveLength(before);
      // Legacy inheritance still uses the project's saved capability snapshot.
      await observe(
        engine,
        "defaulted",
        "legacy-default",
        "legacy-missing-default",
        undefined,
        undefined,
        "researcher",
      );
    } finally {
      await engine.dispose();
    }
  }, 15_000);

  test("keeps legacy clears implicit and rechecks profile availability before admitting input", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-profile-legacy-admission-"));
    dirs.push(root);
    process.env.CODE_SHELL_HOME = join(root, "home");
    writeFileSync(join(root, "CODESHELL.md"), "LEGACY_CLEAR_PROJECT_RULE");
    const settings = new SettingsManager(root, "project");
    for (const name of ["amber", "jade"]) {
      saveWorkspaceProfile({
        name,
        label: name,
        basePreset: "general",
        mainInstruction: `ROLE_${name}`,
      });
    }
    activateWorkspaceProfile(settings, "amber", root);
    const create = () => {
      const engine = new Engine({
        cwd: root,
        settingsScope: "project",
        sessionStorageDir: join(root, "sessions"),
        llm: { provider, model: "profile-choice-fixture", apiKey: "synthetic" } as never,
      });
      (engine as any).hooks.clear();
      return engine;
    };
    let engine = create();
    try {
      let manager = engine.getSessionManager();
      for (const id of ["legacy-clear", "legacy-unset", "strict-inherit"]) {
        const original = await engine.run(`original-${id}`, {
          sessionId: id,
          sandboxMode: "off",
          profileChoice: { kind: "profile", name: "jade" },
        });
        expect(original.reason).toBe("completed");
        expect(JSON.stringify(requests.at(-1))).toContain("ROLE_jade");
      }
      expect(manager.clearSessionWorkspaceProfile("legacy-clear", "jade")).toBe(true);
      manager.setSessionWorkspaceProfile("legacy-unset", undefined);
      manager.setSessionProfileChoice("strict-inherit", { kind: "inherit" });
      expect(deleteWorkspaceProfile("amber")).toBe(true);
      await engine.dispose();
      engine = create();
      manager = engine.getSessionManager();
      for (const id of ["legacy-clear", "legacy-unset"]) {
        expect(manager.readSessionProfileChoice(id)).toBeUndefined();
        expect(
          (await engine.run(`continued-${id}`, { sessionId: id, sandboxMode: "off" })).reason,
        ).toBe("completed");
        const wire = JSON.stringify(requests.at(-1));
        expect(wire).toContain(`original-${id}`);
        expect(wire).toContain("LEGACY_CLEAR_PROJECT_RULE");
        expect(wire).not.toMatch(/ROLE_(amber|jade)/);
      }
      const callsBeforeRejections = requests.length;
      await expect(
        engine.run("strict-default-missing", { sessionId: "strict-inherit" }),
      ).rejects.toThrow(/amber.*unavailable/);
      const sessionId = "legacy-clear";
      const before = manager.readSessionState(sessionId)!;
      const claim = manager.startSessionRunWhenAvailable.bind(manager);
      const probe = spyOn(manager, "startSessionRunWhenAvailable").mockImplementation((...args) => {
        expect(deleteWorkspaceProfile("jade")).toBe(true);
        return claim(...args);
      });
      try {
        await expect(
          engine.run("named-definition-deleted-before-claim", {
            sessionId,
            sandboxMode: "off",
            profileChoice: { kind: "profile", name: "jade" },
            clientMessageId: "deleted-before-claim",
          }),
        ).rejects.toThrow(/jade.*unavailable/);
      } finally {
        probe.mockRestore();
      }
      expect(requests).toHaveLength(callsBeforeRejections);
      const after = manager.resume(sessionId);
      expect(after.state.runId).toBe(before.runId);
      expect(after.state.turnSeq).toBe(before.turnSeq);
      expect(manager.readSessionProfileChoice(sessionId)).toBeUndefined();
      expect(JSON.stringify(after.transcript.getEvents())).not.toContain(
        "named-definition-deleted-before-claim",
      );
      expect(after.transcript.hasClientMessageId("deleted-before-claim")).toBe(false);
      expect(auxiliaryProfileWires.join("\n")).not.toMatch(
        /strict-default-missing|named-definition-deleted-before-claim/,
      );
    } finally {
      await engine.dispose();
    }
  });

  test("persists and switches the digital human without replacing the Session", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-session-profile-"));
    dirs.push(root);
    process.env.CODE_SHELL_HOME = join(root, "home");
    saveWorkspaceProfile({
      name: "researcher",
      label: "研究员",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      mainInstruction: "SESSION_PROFILE_MARKER",
      portableMemory: false,
    });
    saveWorkspaceProfile({
      name: "designer",
      label: "设计师",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      mainInstruction: "DESIGNER_PROFILE_MARKER",
      portableMemory: false,
    });
    const engine = new Engine({
      llm: { provider, model: `profile-${Date.now()}`, apiKey: "test" } as never,
      cwd: root,
      sessionStorageDir: join(root, "sessions"),
      settingsScope: "isolated",
      permissionMode: "bypassPermissions",
      maxTurns: 3,
    });
    (engine as any).hooks.clear();

    await engine.run("first", { sessionId: "profile-work", workspaceProfile: "researcher" });
    await engine.run("second", { sessionId: "profile-work" });
    await engine.run("switch", { sessionId: "profile-work", workspaceProfile: "designer" });
    await engine.run("after switch", { sessionId: "profile-work" });

    expect(prompts.filter((prompt) => prompt.includes("SESSION_PROFILE_MARKER"))).toHaveLength(2);
    expect(prompts.filter((prompt) => prompt.includes("DESIGNER_PROFILE_MARKER"))).toHaveLength(2);
    expect(engine.getSessionManager().resume("profile-work").state.workspaceProfile).toBe(
      "designer",
    );
  }, 15_000);

  test("passes portable profile memory into the run ToolContext", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-session-profile-memory-"));
    dirs.push(root);
    process.env.CODE_SHELL_HOME = join(root, "home");
    saveWorkspaceProfile({
      name: "researcher",
      label: "研究员",
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: true,
    });
    const model = `profile-memory-${Date.now()}`;
    memoryToolScenarios.set(model, 0);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd: root,
      sessionStorageDir: join(root, "sessions"),
      settingsScope: "isolated",
      permissionMode: "bypassPermissions",
      maxTurns: 3,
    });
    (engine as any).hooks.clear();

    await engine.run("remember this for the active digital human", {
      sessionId: "profile-memory-work",
      workspaceProfile: "researcher",
    });

    expect(
      new MemoryManager({ baseDir: workspaceProfileDir("researcher") }).find("profile-tool-wiring")
        ?.content,
    ).toContain("active digital human");
  }, 15_000);
});
