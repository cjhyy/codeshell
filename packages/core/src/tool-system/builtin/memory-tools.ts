/**
 * Registration of the persistent memory tools.
 *
 * Save/Delete default to "ask" so user-scope modifications go through a
 * permission prompt; dream-scope is whitelisted via a PermissionRule in
 * Engine.buildPermissionConfig so the LLM can freely manage its own workspace
 * without prompting. Flag only leaves a note, so it never prompts.
 */
import type { PermissionRule } from "../../types.js";
import type { BuiltinToolExposure } from "./index.js";
import {
  memoryListToolDef,
  memoryListTool,
  memoryReadToolDef,
  memoryReadTool,
  memorySaveToolDef,
  memorySaveTool,
  memoryFlagToolDef,
  memoryFlagTool,
  memoryDeleteToolDef,
  memoryDeleteTool,
} from "./memory.js";

export function memoryTools(
  expose: (
    presetTags: readonly string[],
    options?: Omit<BuiltinToolExposure, "presetTags">,
  ) => BuiltinToolExposure,
  HARNESS_TAGS: readonly string[],
  allow: (tool: string) => PermissionRule[],
) {
  return [
    {
      definition: {
        ...memoryListToolDef,
        source: "builtin",
        permissionDefault: "allow",
        isReadOnly: true,
        isConcurrencySafe: true,
      },
      execute: memoryListTool,
      exposure: expose(HARNESS_TAGS, {
        external: {
          kind: "self-contained",
          status: "exposed",
          reason: "Enumerates memory entries. No side effects.",
        },
        defaultPermissionRules: allow(memoryListToolDef.name),
      }),
    },
    {
      definition: {
        ...memoryReadToolDef,
        source: "builtin",
        permissionDefault: "allow",
        isReadOnly: true,
        isConcurrencySafe: true,
      },
      execute: memoryReadTool,
      exposure: expose(HARNESS_TAGS, {
        external: {
          kind: "self-contained",
          status: "exposed",
          reason: "Reads the user's memory store. No side effects.",
        },
        defaultPermissionRules: allow(memoryReadToolDef.name),
      }),
    },
    {
      definition: {
        ...memorySaveToolDef,
        source: "builtin",
        permissionDefault: "ask",
        isReadOnly: false,
        isConcurrencySafe: false,
      },
      execute: memorySaveTool,
      exposure: expose(HARNESS_TAGS, {
        external: {
          kind: "self-contained",
          status: "exposed",
          reason:
            "Writes to the memory store, so it is a mutation — but a scoped one, into a store the user can read and edit, and it carries the same permission rules as on the native path.",
        },
      }),
    },
    {
      definition: {
        ...memoryFlagToolDef,
        source: "builtin",
        permissionDefault: "allow",
        isReadOnly: false,
        isConcurrencySafe: false,
      },
      execute: memoryFlagTool,
      exposure: expose(HARNESS_TAGS, {
        external: {
          kind: "self-contained",
          status: "exposed",
          reason:
            "Attaches a short review note to an automatic memory. It cannot change or remove any memory, and refuses the ones the user saved.",
        },
        defaultPermissionRules: allow(memoryFlagToolDef.name),
      }),
    },
    {
      definition: {
        ...memoryDeleteToolDef,
        source: "builtin",
        permissionDefault: "ask",
        isReadOnly: false,
        isConcurrencySafe: false,
      },
      execute: memoryDeleteTool,
      exposure: expose(HARNESS_TAGS, {
        external: {
          kind: "self-contained",
          status: "exposed",
          reason: "Mutation, same store and same rules as MemorySave.",
        },
      }),
    },
  ] as const;
}
