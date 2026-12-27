import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { unavailableDirectoryModels } from "../engine/configured-text-model.js";
import { isWebSearchAvailable } from "../tool-system/builtin/web-search.js";
import { noRepoDir, SettingsManager } from "./manager.js";
import {
  effectiveProjectSettings,
  isProjectTrusted,
  setProjectTrustResolver,
  UNTRUSTED_PROJECT_FIELDS,
} from "./project-trust.js";
import { SettingsSchema } from "./schema.js";

describe("project trust", () => {
  let root: string;
  let project: string;
  let restoreHome: () => void;

  const save = (directory: string, settings: Record<string, unknown>) => {
    const file = join(directory, ".code-shell", "settings.json");
    mkdirSync(join(directory, ".code-shell"), { recursive: true });
    writeFileSync(file, JSON.stringify(settings));
    // Reads of a file older than the memo's grace period are cached.
    utimesSync(file, new Date(2020, 1), new Date(2020, 1));
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "project-trust-")));
    project = join(root, "project");
    restoreHome = setTestHome(join(root, "home"));
  });

  afterEach(() => {
    setProjectTrustResolver(null);
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });

  test("every settings field is classified for untrusted projects", () => {
    expect(Object.keys(UNTRUSTED_PROJECT_FIELDS).sort()).toEqual(
      Object.keys(SettingsSchema.shape).sort(),
    );
  });

  test("an untrusted project contributes only the reviewed values", () => {
    const fields = [...Object.keys(SettingsSchema.shape), "aFieldThisVersionDoesNotKnow"];
    const everything = Object.fromEntries(fields.map((field) => [field, { value: field }]));
    expect(effectiveProjectSettings(project, everything, false)).toEqual({});
    expect(
      effectiveProjectSettings(
        project,
        {
          ...everything,
          output: { format: "json", value: "output" },
          memories: { autoExtract: false, value: "memories" },
        },
        false,
      ),
    ).toEqual({ output: { format: "json" }, memories: { autoExtract: false } });
    expect(effectiveProjectSettings(project, { memories: { autoExtract: true } }, false)).toEqual(
      {},
    );
    expect(effectiveProjectSettings(project, everything, true)).toEqual(everything);
  });

  test("can turn off credential auto-approval and external history without changing other capabilities", () => {
    save(join(root, "home"), { credentialUse: { autoApprove: true } });
    const pet = {
      "externalSessions.visible.claude-code": "off",
      "externalSessions.visible.codex": "off",
    };
    save(project, {
      credentialUse: { autoApprove: false },
      capabilityOverrides: { pet: { ...pet, another: "off" }, plugins: { demo: "off" } },
    });
    const settings = new SettingsManager(project, "full", false);
    expect(settings.get().credentialUse?.autoApprove).toBe(false);
    expect(settings.getForScope("project").capabilityOverrides).toEqual({ pet });
    expect(
      effectiveProjectSettings(
        project,
        {
          credentialUse: { autoApprove: true },
          capabilityOverrides: {
            pet: {
              "externalSessions.visible.codex": "on",
              "externalSessions.visible.claude-code": "inherit",
            },
          },
        },
        false,
      ),
    ).toEqual({});
  });

  test("a reader that states no decision gets the host's decision about its own directory", () => {
    const other = join(root, "other");
    for (const directory of [project, other]) save(directory, { search: { provider: "tavily" } });
    const takesEffect = (cwd: string, stated?: boolean) =>
      new SettingsManager(cwd, "full", stated).get().search?.provider === "tavily";

    expect(takesEffect(project)).toBe(true);
    setProjectTrustResolver((cwd) => cwd === project);
    expect(takesEffect(project)).toBe(true);
    expect(takesEffect(other)).toBe(false);
    // The run's own decision wins either way.
    expect(takesEffect(project, false)).toBe(false);
    expect(takesEffect(other, true)).toBe(true);
    setProjectTrustResolver(() => {
      throw new Error("trust store unavailable");
    });
    expect(takesEffect(project)).toBe(false);
  });

  test("a changed decision reaches cached readers without a file change", () => {
    save(project, {
      capabilityOverrides: { skills: { review: "off" } },
      search: { provider: "tavily", apiKey: "fixture-search-key" },
      credentials: [{ id: "key", catalogId: "openai", apiKey: "fixture-key" }],
      modelConnections: [
        { id: "gpt", catalogId: "openai", tag: "text", model: "gpt-4o-mini", credentialId: "key" },
      ],
    });
    const manager = new SettingsManager(project, "full");
    const now = Date.now();
    for (const trusted of [true, false, true]) {
      setProjectTrustResolver(() => trusted);
      expect(manager.getForScope("project", project)).toEqual(
        trusted ? expect.objectContaining({ search: expect.anything() }) : {},
      );
      expect(unavailableDirectoryModels(project, ["gpt"])).toEqual(trusted ? [] : ["gpt"]);
      expect(isWebSearchAvailable(project, now)).toBe(trusted);
    }
  });

  test("the directory of runs without a project keeps the user's settings", () => {
    const settings = {
      capabilityOverrides: { plugins: { "plugin@market": "on" } },
      env: { USER_KEY: "u" },
    };
    save(noRepoDir(), settings);
    setProjectTrustResolver(() => false);
    const read = (stated?: boolean) =>
      new SettingsManager(noRepoDir(), "full", stated).getRawForScope("project", noRepoDir());
    expect(isProjectTrusted(noRepoDir(), false)).toBe(true);
    expect(read()).toEqual(settings);
    // Such a run states false, which only keeps settings that execute code out.
    expect(read(false)).toEqual({ capabilityOverrides: settings.capabilityOverrides });
  });
});
