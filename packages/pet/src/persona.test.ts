import { expect, test } from "bun:test";
import { formatPetPersona, readPetPersonaSettings, resolvePetPersona } from "./persona.js";

test("follows appearance by default, preserves independent overrides and clamps individual fields", () => {
  const config = readPetPersonaSettings({
    overrides: {
      shiro: { personality: " patient ", speakingStyle: "   ", examples: true },
      maki: { examples: "M".repeat(2100) },
    },
  });
  expect(resolvePetPersona(config, "shiro-sprite")).toMatchObject({
    id: "shiro",
    personality: "patient",
  });
  expect(resolvePetPersona(config, "shiro-sprite").speakingStyle).not.toBe("");
  expect(resolvePetPersona(config, "maki-sprite").examples.length).toBe(2000);
  expect(resolvePetPersona(config, "custom-sprite").id).toBe("mimi");
  expect(resolvePetPersona({ ...config, preset: "shiro" }, "maki-sprite").id).toBe("shiro");
  const context = formatPetPersona(resolvePetPersona(config, "shiro-sprite"), {
    responseLanguage: "français",
  });
  expect(context).toContain("Character: Shiro");
  expect(context).toContain("patient");
  expect(context).toContain("français");
  expect(context).toContain("never change tool routing");
});
