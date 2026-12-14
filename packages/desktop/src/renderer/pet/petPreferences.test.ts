import { describe, expect, test } from "bun:test";
import { loadPetChatModelKey, savePetChatModelKey } from "./petPreferences";

function settingsBridge(seed?: unknown) {
  let settings: Record<string, unknown> = seed === undefined ? {} : { pet: { chatModelKey: seed } };
  return {
    getSettings: async () => settings,
    updateSettings: async (_scope: "user", patch: Record<string, unknown>) => {
      const petPatch = patch.pet as Record<string, unknown>;
      const nextKey = petPatch.chatModelKey;
      settings = nextKey === null ? {} : { pet: { chatModelKey: nextKey } };
    },
  };
}

describe("Pet model preference", () => {
  test("round-trips Mimi's model independently from the app default", async () => {
    const bridge = settingsBridge();
    await savePetChatModelKey("deepseek-v4-pro", bridge);
    expect(await loadPetChatModelKey(bridge)).toBe("deepseek-v4-pro");
    await savePetChatModelKey(null, bridge);
    expect(await loadPetChatModelKey(bridge)).toBeNull();
  });

  test.each(["\u0000bad", " padded ", "", 42])("marks the persisted key %s unavailable", async (key) => {
    const bridge = settingsBridge(key);
    expect(await loadPetChatModelKey(bridge)).toBe("");
    await expect(savePetChatModelKey(key as never, bridge)).rejects.toThrow();
    expect(await loadPetChatModelKey(bridge)).toBe("");
    await savePetChatModelKey(null, bridge);
    expect(await loadPetChatModelKey(bridge)).toBeNull();
  });

  test("round-trips external runtime models as Mimi's explicit override", async () => {
    const bridge = settingsBridge("codex/gpt-5.6-sol");
    expect(await loadPetChatModelKey(bridge)).toBe("codex/gpt-5.6-sol");

    await savePetChatModelKey("claude-code/sonnet", bridge);
    expect(await loadPetChatModelKey(bridge)).toBe("claude-code/sonnet");
  });
});
