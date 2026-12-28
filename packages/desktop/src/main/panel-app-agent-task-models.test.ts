import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPanelAgentTaskModelCatalog,
  readPanelTaskModels,
} from "./panel-app-agent-task-models.js";
import { __setTrustFileForTest, setTrust } from "@cjhyy/code-shell-host/project-trust";

describe("buildPanelAgentTaskModelCatalog", () => {
  test("returns configured text connections without credentials or endpoints", () => {
    const result = buildPanelAgentTaskModelCatalog(
      {
        credentials: [{ id: "secret", apiKey: "never-return-this" }],
        defaults: { text: "fast" },
        modelConnections: [
          {
            id: "fast",
            catalogId: "openai",
            tag: "text",
            model: "gpt-5-mini",
            credentialId: "secret",
            baseUrl: "https://private.example.test",
          },
          { id: "image", catalogId: "openai", tag: "image", model: "gpt-image-1" },
          { id: "stale", catalogId: "missing", tag: "text", model: "unknown" },
        ],
      },
      [
        {
          id: "openai",
          displayName: "OpenAI",
          modelPresets: [{ value: "gpt-5-mini", label: "GPT-5 mini" }],
        },
      ],
    );

    expect(result).toEqual({
      defaultModel: "fast",
      models: [
        {
          id: "fast",
          providerId: "openai",
          provider: "OpenAI",
          model: "gpt-5-mini",
          label: "GPT-5 mini",
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("never-return-this");
    expect(JSON.stringify(result)).not.toContain("private.example.test");
  });

  test("omits an invalid default and de-duplicates connection ids", () => {
    const result = buildPanelAgentTaskModelCatalog(
      {
        defaults: { text: "missing" },
        modelConnections: [
          { id: "same", catalogId: "custom", tag: "text", model: "one" },
          { id: "same", catalogId: "custom", tag: "text", model: "two" },
        ],
      },
      [{ id: "custom", displayName: "Custom" }],
    );
    expect(result.defaultModel).toBeUndefined();
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.model).toBe("one");
  });
});

test("the Host projects the bound workspace's configured models without exposing its connection details", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "panel-task-models-"));
  try {
    await mkdir(join(cwd, ".code-shell"));
    await writeFile(
      join(cwd, ".code-shell", "settings.json"),
      JSON.stringify({
        defaults: { text: "panel-model" },
        modelConnections: [
          {
            id: "panel-model",
            catalogId: "openai",
            tag: "text",
            model: "fixture-model",
            baseUrl: "https://owned.invalid",
            credentialId: "private-id",
          },
        ],
      }),
    );
    __setTrustFileForTest(join(cwd, "trust.json"));
    // The project's own models count once the user trusts it, in both processes.
    const own = (models: Array<{ id: string }>) => models.filter(({ id }) => id === "panel-model");
    const undecided = await readPanelTaskModels({ cwd, trustedAtDispatch: true });
    expect(own(undecided.models)).toEqual([]);
    await setTrust(cwd, "trusted");
    const revoked = await readPanelTaskModels({ cwd, trustedAtDispatch: false });
    expect(own(revoked.models)).toEqual([]);
    const result = await readPanelTaskModels({ cwd, trustedAtDispatch: true });
    expect(result.defaultModel).toBe("panel-model");
    expect(result.models).toContainEqual({
      id: "panel-model",
      providerId: "openai",
      provider: expect.any(String),
      model: "fixture-model",
      label: "fixture-model",
    });
    expect(JSON.stringify(result)).not.toContain("owned.invalid");
    expect(JSON.stringify(result)).not.toContain("private-id");
    await expect(readPanelTaskModels({ cwd: ".", trustedAtDispatch: true })).rejects.toThrow(
      "workspace",
    );
  } finally {
    __setTrustFileForTest(null);
    await rm(cwd, { recursive: true, force: true });
  }
});
