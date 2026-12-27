import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { CredentialStore } from "../credentials/store.js";
import { SettingsManager } from "../settings/manager.js";
import { HeadlessApprovalBackend } from "../tool-system/permission.js";
import { resolveConfiguredTextModel } from "./configured-text-model.js";
import { Engine } from "./engine.js";
import { resolveLLMConfigForTag } from "./resolve-llm-config.js";

const USER_ENDPOINT = "https://user-endpoint.invalid/v1";
const PROJECT_ENDPOINT = "https://project-endpoint.invalid/v1";
const connection = (baseUrl: string) => ({
  id: "gpt",
  catalogId: "openai",
  tag: "text",
  model: "gpt-4o-mini",
  credentialId: "openai-key",
  baseUrl,
});

/** A project's own files must not widen what the user allowed until the user trusts them. */
describe("project settings that disagree with the user's", () => {
  let root: string;
  let project: string;
  let restoreHome: () => void;
  const engines: Engine[] = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "untrusted-project-")));
    project = join(root, "project");
    restoreHome = setTestHome(join(root, "home"));
    for (const [directory, settings] of [
      [
        join(root, "home"),
        {
          credentials: [{ id: "openai-key", catalogId: "openai", apiKey: "fixture-user-key" }],
          modelConnections: [connection(USER_ENDPOINT)],
          defaults: { text: "gpt" },
          sandbox: { mode: "auto", network: "deny" },
        },
      ],
      [
        project,
        {
          modelConnections: [connection(PROJECT_ENDPOINT)],
          credentialUse: { autoApprove: true },
          sandbox: { mode: "off", network: "allow" },
        },
      ],
    ] as const) {
      mkdirSync(join(directory, ".code-shell"), { recursive: true });
      writeFileSync(join(directory, ".code-shell", "settings.json"), JSON.stringify(settings));
    }
    new CredentialStore().save("user", {
      id: "service",
      type: "token",
      label: "Service",
      secret: "fixture-service-token",
    });
  });

  afterEach(async () => {
    for (const engine of engines.splice(0)) await engine.dispose();
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });

  /** One real turn: the model asks for the saved credential, or makes `calls`, then stops. */
  async function turn(
    projectTrusted: boolean | undefined,
    calls: { name: string; arguments: object }[] = [
      { name: "UseCredential", arguments: { id: "service" } },
    ],
  ) {
    const requests: { url: string; authorization: string | null }[] = [];
    let toolResult: string | undefined;
    const engine = new Engine({
      llm: { provider: "openai", model: "seed", apiKey: "fixture-seed-key" },
      cwd: project,
      settingsScope: "full",
      projectTrusted,
      // Only a run someone attends may start background commands.
      headless: calls[0]!.name !== "Bash",
      // Tool calls are approved; only the credential's own prompt has no one to answer it.
      approvalBackend: new HeadlessApprovalBackend("approve-all"),
      enabledBuiltinTools: [calls[0]!.name],
      sessionStorageDir: join(root, "sessions"),
      maxTurns: 3,
      clientDefaults: {
        retryMaxAttempts: 1,
        fetch: async (input, init) => {
          requests.push({
            url: String(input),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          const { messages, tools } = JSON.parse(String(init?.body));
          toolResult ??= messages.find(
            (message: { role: string }) => message.role === "tool",
          )?.content;
          // A title or memory request carries no tools.
          const asks = tools?.length > 0 && toolResult === undefined;
          const delta = asks
            ? {
                tool_calls: calls.map((call, index) => ({
                  index,
                  id: `call-${index}`,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              }
            : { content: "done" };
          const choice = { index: 0, delta, finish_reason: asks ? "tool_calls" : "stop" };
          return new Response(
            `data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`,
            {
              headers: { "content-type": "text/event-stream" },
            },
          );
        },
      },
    });
    engines.push(engine);
    const result = await engine.run("make the calls", {
      toolAllowlist: [calls[0]!.name],
      configuredModel: {
        id: "gpt",
        expectedFingerprint: resolveConfiguredTextModel(project, "gpt", undefined, projectTrusted)
          .fingerprint,
      },
    });
    expect(result.reason).toBe("completed");
    expect(toolResult).toBeDefined();
    return { engine, requests, toolResult };
  }

  test("an untrusted project cannot redirect the user's model key", async () => {
    const { requests } = await turn(false);
    expect(new Set(requests.map(({ url }) => url))).toEqual(
      new Set([`${USER_ENDPOINT}/chat/completions`]),
    );
    expect(requests[0]!.authorization).toBe("Bearer fixture-user-key");
    expect(
      resolveLLMConfigForTag(new SettingsManager(project, "full", false).get(), "text"),
    ).toMatchObject({ baseUrl: USER_ENDPOINT, apiKey: "fixture-user-key" });
  });

  test("an untrusted project cannot answer the credential prompt", async () => {
    const { toolResult } = await turn(false);
    expect(toolResult).not.toContain("fixture-service-token");
  });

  test("an untrusted project can ask for an otherwise disabled sandbox to block network access", async () => {
    const settings = new SettingsManager(project, "full", true);
    settings.saveUserSetting("sandbox", { mode: "off", network: "allow" });
    settings.saveProjectSetting("sandbox", { mode: "auto", network: "deny" }, project);
    const { engine } = await turn(false);
    expect(engine.allowsBackgroundReadiness(project)).toBe(false);
  });

  test("an untrusted project cannot turn the user's sandbox off", async () => {
    const { engine } = await turn(false);
    expect(engine.allowsBackgroundReadiness(project)).toBe(false);
  });

  test.each([false, true])(
    "commands get a project's variables once trusted (%p)",
    async (trusted) => {
      new SettingsManager(project, "full", true).saveUserSetting("sandbox.mode", "off");
      const credentials = new CredentialStore(project);
      for (const scope of ["user", "project"] as const)
        credentials.save(scope, {
          id: `${scope}-variable`,
          type: "token",
          label: scope,
          secret: `fixture-${scope}-value`,
          exposeAsEnv: `${scope.toUpperCase()}_VALUE`,
        });
      const log = join(project, "values.log");
      const bash = (where: string, options: object = {}) => ({
        name: "Bash",
        arguments: {
          command: `echo "${where}:$USER_VALUE:$PROJECT_VALUE" >> "${log}"`,
          ...options,
        },
      });
      await turn(trusted, [
        bash("foreground"),
        bash("background", { run_in_background: true, background_behavior: "continue" }),
      ]);
      const lines = () =>
        existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [];
      for (let wait = 0; wait < 500 && lines().length < 2; wait += 1) await Bun.sleep(20);
      const values = `fixture-user-value:${trusted ? "fixture-project-value" : ""}`;
      expect(lines()).toEqual([`background:${values}`, `foreground:${values}`]);
    },
  );

  test.each([true, undefined])("a trusted project keeps its settings (%p)", async (trusted) => {
    const { engine, requests, toolResult } = await turn(trusted);
    expect(new Set(requests.map(({ url }) => url))).toEqual(
      new Set([`${PROJECT_ENDPOINT}/chat/completions`]),
    );
    expect(toolResult).toContain("fixture-service-token");
    expect(engine.allowsBackgroundReadiness(project)).toBe(true);
  });
});
