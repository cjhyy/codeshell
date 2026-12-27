import { describe, expect, test } from "bun:test";
import { saveProfileThroughHost, type ProfileSaveHost } from "./profile-save-runtime";

function host(directory: () => unknown[]) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const value: ProfileSaveHost = {
    async callBusiness(method, params) {
      calls.push({ method, params });
      if (method === "external-runtime/models") return directory();
      if (method === "profiles/save") return { saved: true };
      throw new Error(`unexpected ${method}`);
    },
  };
  return { value, calls };
}

const codex = [{ key: "codex/gpt-5", label: "GPT-5", provider: "codex" }];
const profile = (runtime?: unknown) => ({
  name: "writer",
  label: "Writer",
  basePreset: "general",
  ...(runtime ? { runtime } : {}),
});
const signal = () => new AbortController().signal;

describe("profiles:save Host re-check", () => {
  test("a profile without a runtime preference saves without reading the directory", async () => {
    const { value, calls } = host(() => codex);
    await saveProfileThroughHost(
      value,
      profile(),
      { projectId: "p" } as never,
      signal(),
      "/usr/bin",
    );
    expect(calls.map((call) => call.method)).toEqual(["profiles/save"]);
  });

  test("an approved, reachable base saves after reading the Host directory with the real command arguments", async () => {
    const { value, calls } = host(() => codex);
    const result = await saveProfileThroughHost(
      value,
      profile({ id: "codex", model: "gpt-5" }),
      null,
      signal(),
      "/opt/bin:/usr/bin",
    );
    expect(result).toEqual({ saved: true });
    expect(calls).toEqual([
      {
        method: "external-runtime/models",
        params: { searchPath: "/opt/bin:/usr/bin", includeLocal: true },
      },
      {
        method: "profiles/save",
        params: { profile: profile({ id: "codex", model: "gpt-5" }), target: null, expected: null },
      },
    ]);
  });

  test("a base revoked after the user confirmed in the editor is refused with zero writes", async () => {
    let approved = true;
    const { value, calls } = host(() => (approved ? codex : []));
    approved = false;
    await expect(
      saveProfileThroughHost(value, profile({ id: "codex", model: "gpt-5" }), null, signal(), ""),
    ).rejects.toThrow("不在本机已批准的运行时目录");
    expect(calls.some((call) => call.method === "profiles/save")).toBe(false);
  });

  test("an unreachable persona channel or a model the base no longer offers writes nothing", async () => {
    const local = [{ key: "external-runtime/acp/local-agent/", label: "Local", provider: "acp" }];
    for (const [directory, runtime, message] of [
      [local, { id: "local-agent" }, "没有承载数字人人设的通道"],
      [codex, { id: "codex", model: "o9" }, "不提供模型 o9"],
    ] as const) {
      const { value, calls } = host(() => [...directory]);
      await expect(
        saveProfileThroughHost(value, profile(runtime), null, signal(), ""),
      ).rejects.toThrow(message);
      expect(calls.map((call) => call.method)).toEqual(["external-runtime/models"]);
    }
  });

  test("a cancelled save stops before writing", async () => {
    const controller = new AbortController();
    const { value, calls } = host(() => {
      controller.abort(new Error("closed"));
      return codex;
    });
    await expect(
      saveProfileThroughHost(value, profile({ id: "codex" }), null, controller.signal, ""),
    ).rejects.toThrow("closed");
    expect(calls.map((call) => call.method)).toEqual(["external-runtime/models"]);
  });
});
