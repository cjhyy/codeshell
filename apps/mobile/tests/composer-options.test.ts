import { expect, test } from "bun:test";
import { parseMobileWorkSessionInput } from "../../../packages/server/src/mobile-remote/session-input-fields";
import {
  commandSuggestions,
  configuredEffort,
  permissionChoices,
  type PermissionPanel,
} from "../src/composer-options";
import type { HostConfiguration } from "../src/host-configuration";

const commands = [
  {
    revision: "a".repeat(64),
    command: "/find",
    name: "查找",
    description: "查找记录",
    source: "项目技能",
  },
  {
    revision: "b".repeat(64),
    command: "/finish",
    name: "完成",
    description: "完成处理",
    source: "会话命令",
  },
];

test("only declared, complete and unambiguous slash candidates match the initial token", () => {
  expect(commandSuggestions("/", undefined)).toEqual([]);
  for (const revision of [undefined, "", "old"]) {
    expect(commandSuggestions("/", [{ ...commands[0]!, revision }])).toEqual([]);
  }
  expect(commandSuggestions("/", commands)).toEqual(commands);
  expect(commandSuggestions("/FiN", commands)).toEqual(commands);
  expect(commandSuggestions("/查找", commands)).toEqual([commands[0]]);
  for (const text of ["", "abc/", "/find arg", "/find\n", "//", "/tmp/log"])
    expect(commandSuggestions(text, commands)).toEqual([]);
  for (const key of ["command", "name", "description", "source"])
    expect(commandSuggestions("/", [{ ...commands[0]!, [key]: " " }])).toEqual([]);
  expect(
    commandSuggestions("/", [
      { ...commands[0]!, command: "/find\nrun" },
      ...commands,
      commands[0]!,
    ]),
  ).toEqual([commands[1]]);
});

const panel: PermissionPanel = {
  target: { id: "fixture", kind: "work" },
  current: "default",
  options: [
    { value: "default", label: "请求批准", description: "操作前询问" },
    { value: "bypassPermissions", label: "完全访问", description: "高风险" },
  ],
  request: () => {},
};
test("mode selection requires a Host-owned set containing the current mode and a choice", () => {
  expect(permissionChoices(undefined)).toEqual([]);
  expect(permissionChoices(panel)).toEqual(panel.options);
  expect(permissionChoices({ ...panel, current: "acceptEdits" })).toEqual([]);
  expect(permissionChoices({ ...panel, options: [panel.options[0]!] })).toEqual([]);
  expect(permissionChoices({ ...panel, options: [...panel.options, panel.options[0]!] })).toEqual(
    [],
  );
});

const model = { id: "one", label: "Model A" };
const config = (value: unknown = "high", control = "enum", unavailable: string[] = []) =>
  ({
    connections: [
      {
        id: model.id,
        model: "a",
        tag: "text",
        catalogId: "local",
        paramValues: { reasoning: value },
        unavailableParameters: unavailable,
      },
    ],
    catalog: [
      {
        id: "local",
        modelPresets: [
          {
            value: "a",
            label: "Model A",
            parameters: [{ name: "reasoning", control, options: ["high", "low"], default: "low" }],
          },
        ],
      },
    ],
  }) as unknown as HostConfiguration;
test("show only an explicit supported effort for the same configured connection", () => {
  expect(configuredEffort(model, config())).toBe("high");
  expect(configuredEffort(model, config("low"))).toBe("low");
  expect(configuredEffort(model, null)).toBeUndefined();
  expect(configuredEffort({ ...model, id: "other" }, config())).toBeUndefined();
  expect(configuredEffort({ ...model, label: "Other" }, config())).toBeUndefined();
  expect(configuredEffort(model, config(null))).toBeUndefined();
  expect(configuredEffort(model, config("max"))).toBeUndefined();
  expect(configuredEffort(model, config("high", "toggle"))).toBeUndefined();
  expect(configuredEffort(model, config("high", "enum", ["reasoning"]))).toBeUndefined();
  const duplicate = config();
  duplicate.connections.push(duplicate.connections[0]!);
  expect(configuredEffort(model, duplicate)).toBeUndefined();
});

test("effort metadata must identify exactly one provider and preset, including reasoning_effort", () => {
  const duplicateProvider = config();
  duplicateProvider.catalog.push(duplicateProvider.catalog[0]!);
  expect(configuredEffort(model, duplicateProvider)).toBeUndefined();
  const duplicatePreset = config();
  const presets = duplicatePreset.catalog[0]!.modelPresets!;
  presets.push(presets[0]!);
  expect(configuredEffort(model, duplicatePreset)).toBeUndefined();
  const standard = config();
  standard.catalog[0]!.modelPresets![0]!.parameters![0]!.name = "reasoning_effort";
  standard.connections[0]!.paramValues = { reasoning_effort: "low" };
  expect(configuredEffort(model, standard)).toBe("low");
});

test("the current V2 work input accepts the configured model ID and refuses unattested effort or queue fields", () => {
  const input = {
    text: "继续",
    nativeConnectionId: "one",
    permissionMode: "default",
    attachments: [],
  };
  expect(parseMobileWorkSessionInput(input)?.nativeConnectionId).toBe("one");
  for (const patch of [
    { effort: "high" },
    { reasoning_effort: "high" },
    { queue: true },
    { modelKey: "codex/fixture" },
  ])
    expect(parseMobileWorkSessionInput({ ...input, ...patch })).toBeUndefined();
});

import { MobileMessageDraft } from "../src/message-draft";
test("turn model is frozen for an image retry and cleared after its receipt", async () => {
  const draft = new MobileMessageDraft();
  const turnModel = { id: "text", revision: "a".repeat(64), effort: "high" as const };
  draft.model = { kind: "turn", label: "test", ...turnModel };
  draft.edit("photo");
  draft.addAttachments([
    {
      kind: "image",
      previewUri: "local",
      clientId: "file",
      file: { name: "a.png", size: 1, mime: "image/png" },
    } as never,
  ]);
  let original = "";
  await draft.send(
    async (input) => {
      original = input.clientMessageId!;
      expect(input.turnModel).toEqual(turnModel);
      expect(input.nativeConnectionId).toBeUndefined();
      input.onUncertain!(original);
      return false;
    },
    "s",
    () => {},
  );
  draft.model = { kind: "turn", label: "test", ...turnModel, effort: "low" };
  await draft.send(
    async (input) => {
      expect(input.turnModel).toEqual(turnModel);
      expect(input.clientMessageId).toBe(original);
      expect(input.attachments[0]?.clientId).toBe("file");
      return true;
    },
    "s",
    () => {},
  );
  expect(draft.model).toBeUndefined();
  expect(draft.empty).toBe(true);
});
