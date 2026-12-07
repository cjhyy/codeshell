import { expect, test } from "bun:test";
import type { HostConfiguration } from "../apps/mobile/src/host-configuration";
import { modelOptions, modelPublisher } from "../apps/mobile/src/model-options";
import { groupModelOptions } from "../packages/web/src/lib/modelGroups";

test("mobile choices retain native and runtime routes across nested publisher groups", () => {
  const base = { tag: "text", baseUrl: "", needsKey: true, hasApiKey: true };
  const config: HostConfiguration = {
    workspace: { path: "", skillDirectories: [] },
    defaults: {},
    skills: [],
    mcpServers: [],
    restartRequired: false,
    catalog: [
      {
        id: "relay",
        displayName: "Gateway",
        adapterKind: "openrouter",
        modelPresets: [
          { value: "~anthropic/claude-opus-latest", label: "Shared label" },
          { value: "openai/gpt", label: "Shared label" },
        ],
      },
    ],
    connections: [
      { ...base, id: "a", catalogId: "relay", model: "~anthropic/claude-opus-latest" },
      { ...base, id: "b", catalogId: "relay", model: "openai/gpt" },
      { ...base, id: "c", catalogId: "relay", model: "openai/gpt" },
      { ...base, id: "img", catalogId: "relay", tag: "image", model: "image" },
    ],
  };
  const runtime = {
    kind: "codex" as const,
    key: "codex/gpt",
    label: "Shared label",
    provider: "codex",
    maxContextTokens: 128000,
    supportsVision: true,
  };
  const choices = modelOptions(config, [runtime], "native:");
  const [gateway, codex] = groupModelOptions(choices);
  expect(gateway.provider).toBe("Gateway");
  expect(
    groupModelOptions(gateway.options, (o) => o.publisher!).map((g) => [
      g.provider,
      g.options.map((o) => o.value),
    ]),
  ).toEqual([
    ["Anthropic", ["native:a"]],
    ["OpenAI", ["native:b", "native:c"]],
  ]);
  expect(codex.options.map((o) => o.value)).toEqual(["codex/gpt"]);
  expect(modelOptions(config).map((o) => o.value)).toEqual(["a", "b", "c"]);
  expect(modelPublisher("openai", "custom/local")).toBeUndefined();
  expect(modelPublisher("openrouter", "local")).toBeUndefined();
  expect(modelPublisher("openrouter", "new-provider/model")).toBe("new-provider");
});
