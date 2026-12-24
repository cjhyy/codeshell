import { describe, expect, test } from "bun:test";
import {
  ExternalRuntimeToolPresets,
  externalToolPresetId,
} from "./external-runtime-tool-presets.js";

describe("tool-free presets", () => {
  test("Focus organize is the notice-reply profile under its own identity", () => {
    const presets = new ExternalRuntimeToolPresets();
    const reply = presets.profile("a", { preset: "pet-notice-reply", instructions: "Only JSON." })!;
    const organize = presets.profile("b", {
      preset: "focus-organize",
      instructions: "Only JSON.",
    })!;
    expect(reply.id).toBe("pet-notice-reply-interpreter");
    expect(organize.id).toBe("focus-organize");
    expect(externalToolPresetId({ preset: "focus-organize", instructions: "other" })).toBe(
      "focus-organize",
    );
    const plain = (profile: typeof reply) => ({
      ...profile,
      id: "",
      services: profile.services(),
      visibility: profile.visibility(),
    });
    expect(plain(organize)).toEqual(plain(reply));
    expect(organize).toMatchObject({
      catalog: [],
      instructions: "Only JSON.",
      readOnly: true,
      disableMemory: true,
      sessionKind: "pet",
      maxToolCalls: 1,
    });
    expect(organize.mimiHost).toBeUndefined();
  });

  test("a tool-free run keeps no run services and reports nothing", () => {
    const presets = new ExternalRuntimeToolPresets();
    presets.beginRun("b", { preset: "focus-organize", instructions: "Only JSON." });
    expect(presets.captureResult("b")).toBeUndefined();
  });
});
