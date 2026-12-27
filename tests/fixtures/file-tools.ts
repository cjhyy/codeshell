import { CODING_TOOLS } from "../../packages/coding/src/index.js";
import { HookRegistry } from "../../packages/core/src/hooks/registry.js";
import { BUILTIN_TOOLS } from "../../packages/core/src/tool-system/builtin/index.js";
import type { ToolContext } from "../../packages/core/src/tool-system/context.js";
import { ToolExecutor } from "../../packages/core/src/tool-system/executor.js";
import type { InvestigationGuard } from "../../packages/core/src/tool-system/investigation-guard.js";
import { PermissionClassifier } from "../../packages/core/src/tool-system/permission.js";
import { ToolRegistry } from "../../packages/core/src/tool-system/registry.js";

let calls = 0;

/** Runs the real tools through the real executor, with nothing left to approve. */
export function fileTools(
  context: Partial<ToolContext>,
  hooks = new HookRegistry(),
  guard?: InvestigationGuard,
) {
  const executor = new ToolExecutor(
    new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] }),
    new PermissionClassifier([], "bypassPermissions"),
    hooks,
  );
  executor.setContext(context as ToolContext);
  executor.setInvestigationGuard(guard);
  return (toolName: string, args: Record<string, unknown>) =>
    executor.executeSingle({ id: `call-${++calls}`, toolName, args });
}

/** The arguments of an ApplyPatch call. */
export const patch = (...lines: string[]) => ({
  patch: `*** Begin Patch\n${lines.join("\n")}\n*** End Patch\n`,
});
