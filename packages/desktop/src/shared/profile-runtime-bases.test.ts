import { describe, expect, test } from "bun:test";
import { assertProfileRuntimeReachable, runtimeBasesFromDirectory } from "./profile-runtime-bases";

const NOW = 1_000;
const directory = [
  { key: "conn-a", label: "Sonnet", provider: "anthropic" },
  { key: "codex/gpt-5", label: "GPT-5", provider: "codex", providerLabel: "Codex" },
  { key: "codex/gpt-5-mini", label: "GPT-5 mini", provider: "" },
  {
    key: "claude-code/opus",
    label: "Opus",
    provider: "claude-code",
    workspaceVersionExpiresAt: NOW,
  },
  {
    key: "external-runtime/acp/local-agent/",
    label: "Local",
    provider: "acp",
    providerLabel: "Local agent",
  },
];

describe("runtimeBasesFromDirectory", () => {
  test("groups the picker snapshot by runtime with honest status", () => {
    const bases = runtimeBasesFromDirectory(directory, NOW);
    expect(bases.map((base) => base.id)).toEqual(["native", "codex", "claude-code", "local-agent"]);
    const [native, codex, claude, local] = bases;
    expect(native).toMatchObject({ label: "CodeShell", available: true, personaReachable: true });
    expect(codex?.models.map((model) => [model.model, model.available])).toEqual([
      ["gpt-5", true],
      ["gpt-5-mini", false],
    ]);
    expect(codex?.available).toBe(true);
    expect(claude).toMatchObject({ available: false, personaReachable: true });
    expect(claude?.reason).toContain("重新核验");
    expect(local).toMatchObject({ label: "Local agent", available: true, personaReachable: false });
    expect(local?.personaReason).toContain("没有承载数字人人设的通道");
  });

  test("does not mutate the snapshot", () => {
    const frozen = Object.freeze(directory.map((entry) => Object.freeze({ ...entry })));
    expect(() => runtimeBasesFromDirectory(frozen, NOW)).not.toThrow();
  });
});

describe("assertProfileRuntimeReachable", () => {
  test("accepts native, no preference and an offered model", () => {
    expect(() => assertProfileRuntimeReachable(undefined, [], NOW)).not.toThrow();
    expect(() => assertProfileRuntimeReachable({ id: "native" }, [], NOW)).not.toThrow();
    expect(() =>
      assertProfileRuntimeReachable({ id: "codex", model: "gpt-5" }, directory, NOW),
    ).not.toThrow();
    expect(() => assertProfileRuntimeReachable({ id: "codex" }, directory, NOW)).not.toThrow();
  });

  test.each([
    [{ id: "gemini" }, "不在本机已批准的运行时目录"],
    [{ id: "local-agent" }, "没有承载数字人人设的通道"],
    [{ id: "claude-code", model: "opus" }, "重新核验"],
    [{ id: "codex", model: "gpt-5-mini" }, "不提供模型 gpt-5-mini"],
    [{ id: "codex", model: "o9" }, "不提供模型 o9"],
  ])("refuses %j", (runtime, message) => {
    expect(() => assertProfileRuntimeReachable(runtime, directory, NOW)).toThrow(message);
  });
});
