import { describe, expect, test } from "bun:test";
import { permissionModes } from "../../../../core/src/permission-mode.js";
import { assertProfilePermissionCeiling } from "../../../../core/src/profile/permission-ceiling.js";
import { assertExternalPermissionCeiling } from "./external-runtime-permission-ceiling.js";

const refuses = (run: () => void) => {
  try {
    run();
    return false;
  } catch {
    return true;
  }
};

describe("external permission ceiling", () => {
  test("matches Core's native table for every mode pair", () => {
    for (const ceiling of permissionModes)
      for (const mode of permissionModes)
        expect([
          mode,
          ceiling,
          refuses(() => assertExternalPermissionCeiling(mode, ceiling)),
        ]).toEqual([mode, ceiling, refuses(() => assertProfilePermissionCeiling(mode, ceiling))]);
  });

  test("an omitted external mode is checked as default and refused with a code", () => {
    expect(() => assertExternalPermissionCeiling(undefined, "default")).not.toThrow();
    let code: unknown;
    try {
      assertExternalPermissionCeiling(undefined, "plan");
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe("PROFILE_PERMISSION_CEILING");
  });
});
