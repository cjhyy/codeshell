import { describe, expect, test } from "bun:test";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import {
  BUILTIN_TOOLS,
  assertExternalToolReviewSnapshot,
  createExternalToolReviewSnapshot,
  deriveExternalToolExposure,
  FIRST_PHASE_EXPOSURE,
  REVIEWED_EXTERNAL_TOOL_EXPOSURE,
} from "@cjhyy/code-shell-core/extension";
import { CODING_TOOLS } from "@cjhyy/code-shell-capability-coding";
import { PET_MANAGER_TOOL_CATALOG } from "@cjhyy/code-shell-pet/capability";
import { EXTERNAL_GOAL_TOOL_CATALOG } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { EXTERNAL_MIMI_TOOL_CATALOG } from "./external-runtime-mimi-tools.js";

describe("Desktop composed external exposure review", () => {
  test("every declared core, coding and Host controller contract matches the full snapshot", () => {
    const catalog = [
      ...new Map(
        [
          ...BUILTIN_TOOLS,
          ...CODING_TOOLS,
          ...EXTERNAL_GOAL_TOOL_CATALOG,
          ...EXTERNAL_MIMI_TOOL_CATALOG,
          ...PET_MANAGER_TOOL_CATALOG,
        ].map((tool) => [tool.definition.name, tool]),
      ).values(),
    ];
    expect(() =>
      assertExternalToolReviewSnapshot(createExternalToolReviewSnapshot(catalog)),
    ).not.toThrow();
    expect(createExternalToolReviewSnapshot(catalog)).toHaveLength(
      REVIEWED_EXTERNAL_TOOL_EXPOSURE.length,
    );
  });

  test("the original reviewed set is unchanged and only the explicit controller grants Goal tools", () => {
    const registry = new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] });
    const original = [...FIRST_PHASE_EXPOSURE.toolNames].sort();
    expect(
      [...deriveExternalToolExposure(registry, { goalController: true }).toolNames].sort(),
    ).toEqual(original);
    for (const { definition, exposure } of EXTERNAL_GOAL_TOOL_CATALOG) {
      registry.unregisterTool(definition.name);
      registry.registerTool(definition, async () => "fixture", exposure);
    }
    expect([...deriveExternalToolExposure(registry).toolNames].sort()).toEqual(original);
    expect(
      [...deriveExternalToolExposure(registry, { goalController: true }).toolNames].sort(),
    ).toEqual(
      [...original, ...EXTERNAL_GOAL_TOOL_CATALOG.map((tool) => tool.definition.name)].sort(),
    );
  });

  test("Mimi tools are exposed only when the Host opts into its in-process handlers", () => {
    const registry = new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] });
    const original = [...FIRST_PHASE_EXPOSURE.toolNames].sort();
    // Without the Host executors, the option alone grants nothing.
    expect([...deriveExternalToolExposure(registry, { mimiHost: true }).toolNames].sort()).toEqual(
      original,
    );
    for (const { definition, exposure } of EXTERNAL_MIMI_TOOL_CATALOG)
      registry.registerTool(definition, async () => "fixture", exposure);
    expect([...deriveExternalToolExposure(registry).toolNames].sort()).toEqual(original);
    expect(
      [...deriveExternalToolExposure(registry, { goalController: true }).toolNames].sort(),
    ).toEqual(original);
    expect([...deriveExternalToolExposure(registry, { mimiHost: true }).toolNames].sort()).toEqual(
      [...original, "NotifyMe", "ReportToMimi", "RequestMimiDelivery"].sort(),
    );
    // The bookkeeping flag rides on the registration (an "OK, I'll tell you" turn is idle).
    for (const name of ["NotifyMe", "ReportToMimi", "RequestMimiDelivery"])
      expect(registry.getTool(name)?.bookkeeping).toBe(true);
  });

  test("manager contracts require explicit Host opt-in without widening the default surface", () => {
    const registry = new ToolRegistry({
      toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS, ...PET_MANAGER_TOOL_CATALOG],
    });
    const original = [...FIRST_PHASE_EXPOSURE.toolNames].sort();
    const managers = PET_MANAGER_TOOL_CATALOG.map((tool) => tool.definition.name).sort();
    expect([...deriveExternalToolExposure(registry).toolNames].sort()).toEqual(original);
    expect(
      [...deriveExternalToolExposure(registry, { goalController: true }).toolNames].sort(),
    ).toEqual(original);
    expect([...deriveExternalToolExposure(registry, { mimiHost: true }).toolNames].sort()).toEqual(
      [...original, ...managers].sort(),
    );
    const managerOnly = new ToolRegistry({ toolCatalog: PET_MANAGER_TOOL_CATALOG });
    expect(deriveExternalToolExposure(managerOnly).toolNames.size).toBe(0);
    expect(
      [...deriveExternalToolExposure(managerOnly, { mimiHost: true }).toolNames].sort(),
    ).toEqual(managers);
    for (const name of [
      "Bash",
      "Read",
      "DriveAgent",
      "NotifyMe",
      "ReportToMimi",
      "RequestMimiDelivery",
    ])
      expect(deriveExternalToolExposure(managerOnly, { mimiHost: true }).toolNames.has(name)).toBe(
        false,
      );
  });
});
