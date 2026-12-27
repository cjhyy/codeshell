/**
 * ConfigTool — read or update project settings.
 */

import type { ToolDefinition } from "../../types.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SettingsManager, setDottedSetting } from "../../settings/manager.js";
import { isProjectTrusted } from "../../settings/project-trust.js";
import type { ToolContext } from "../context.js";
import { classifyPath, enforcePathPolicyWithApproval } from "../path-policy.js";

export const configToolDef: ToolDefinition = {
  name: "Config",
  description:
    "Read or update the project's .code-shell/settings.json configuration. " +
    "Use action 'read' to see current settings, or 'write' to update a key.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["read", "write"],
        description: "'read' to view settings, 'write' to update a key",
      },
      key: {
        type: "string",
        description: "Dot-notation key path (e.g. 'model.temperature'). Required for 'write'.",
      },
      value: {
        description: "Value to set. Required for 'write'.",
      },
    },
    required: ["action"],
  },
};

export interface ConfigToolDeps {
  makeSettingsManager(cwd: string, scope: "full" | "project"): SettingsManager;
  /** Test seam: awaited inside the write path, after the key/value checks and
   *  before the value is persisted, so a test can park one writer in the
   *  read→write window and drive a deterministic interleaving. */
  beforeWrite?: () => Promise<void>;
}

const DEFAULT_DEPS: ConfigToolDeps = {
  // This tool shows and edits the file itself, whether or not it is in effect.
  makeSettingsManager: (cwd, scope) => new SettingsManager(cwd, scope, true),
};

/** Factory so tests can inject a SettingsManager (barrier/fake); production
 *  uses the default instance-per-call, matching the other builtins. */
export function makeConfigTool(deps: ConfigToolDeps = DEFAULT_DEPS) {
  return async function configTool(
    args: Record<string, unknown>,
    ctx?: ToolContext,
  ): Promise<string> {
    return runConfigTool(args, ctx, deps);
  };
}

export async function configTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  return runConfigTool(args, ctx, DEFAULT_DEPS);
}

async function runConfigTool(
  args: Record<string, unknown>,
  ctx: ToolContext | undefined,
  deps: ConfigToolDeps,
): Promise<string> {
  const action = args.action as string;
  const cwd = ctx?.cwd ?? process.cwd();
  const configPath = join(cwd, ".code-shell", "settings.json");

  if (action === "read") {
    // Config's independent approval covers its fixed settings resource. Use
    // the strict settings reader here so that a link cannot redirect it.
    const blocked = await enforcePathPolicyWithApproval(join(cwd, ".code-shell"), "read", ctx);
    if (blocked) return blocked;
    if (!existsSync(configPath)) {
      return "No project settings found. Use /init to create one.";
    }
    try {
      const raw = deps.makeSettingsManager(cwd, "project").getRawForScope("project", cwd, {
        strict: true,
      });
      return JSON.stringify(raw, null, 2);
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (action === "write") {
    // Config already has its own tool approval. It is a structured, single-key
    // mutation through SettingsManager, not an arbitrary file write: authorize
    // its fixed project directory without granting Write/Edit access to the
    // credential-bearing settings file. SettingsManager rejects linked state
    // directories/files and validates the value inside its locked transaction.
    if (ctx?.planMode) return "Error: Plan mode does not allow settings writes.";
    // `.code-shell` is a protected path, but Config's own approval already
    // covers it; only re-ask when the directory resolves outside the workspace.
    const stateDir = join(cwd, ".code-shell");
    const target = classifyPath(stateDir, {
      workspaceRoot: cwd,
      workspaceRoots: ctx?.workspace?.roots.map((root) => root.path),
      operation: "write",
    });
    if (!(target.protectedScope && target.matchedRoot)) {
      const blocked = await enforcePathPolicyWithApproval(stateDir, "write", ctx);
      if (blocked) return blocked;
    }
    const key = args.key as string;
    const value = args.value;
    if (!key) return "Error: 'key' is required for write action.";
    if (value === undefined) return "Error: 'value' is required for write action.";

    // Validate the key BEFORE touching disk, preserving the existing contract
    // that an unsafe dotted key is rejected without creating settings.json.
    // setDottedSetting is the same validator saveProjectSetting applies inside
    // the lock; running it here on a throwaway object only surfaces the error.
    try {
      setDottedSetting({}, key, value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `Error: ${message}`;
    }

    await deps.beforeWrite?.();
    if (ctx?.signal?.aborted) return "Error: settings write cancelled — run stopped";

    // Never resurrect a deleted project root: a recursive mkdir of
    // <cwd>/.code-shell would recreate `cwd` itself as an empty shell when the
    // directory has been deleted (e.g. a stale session pointing at a removed
    // dir). If the project root is gone, the project is gone — don't write.
    if (!existsSync(cwd)) {
      return `Error: project directory does not exist: ${cwd}`;
    }

    // Persist through SettingsManager rather than a hand-rolled
    // read → modify → writeFileSync. That path had no lock and no temp+rename,
    // so two writers that both read before either wrote each persisted their
    // own stale snapshot and silently dropped the other's key (the class
    // documented in utils/file-mutex.ts). saveProjectSetting re-reads inside
    // the lock, writes atomically, and invalidates the merged cache so a
    // following read sees this write.
    //
    // Side effect worth knowing about on a YAML-configured project:
    // SettingsManager reads a sibling settings.yaml when settings.json is
    // absent but always writes back JSON, so the first write folds the YAML
    // content into a new settings.json and the now-shadowed YAML is left on
    // disk. That is SettingsManager's established behaviour for every caller,
    // and it is strictly better than what this tool used to do (write the one
    // new key and lose the YAML content entirely) — so it is inherited
    // deliberately rather than special-cased here.
    //
    // saveProjectSetting throws on a hostile state dir (a `.code-shell` that is
    // a file or a link) and on an existing-but-unreadable settings file, where
    // it refuses to overwrite rather than rewrite from {}. The old hand-rolled
    // write also threw on those inputs, but let the exception escape; every
    // other failure in this tool is reported as a string, so convert it here.
    //
    // Note the file mode also changed: the old writeFileSync left settings.json
    // at the umask default (typically 0644), while SettingsManager writes 0600.
    // settings.json can hold plaintext API keys, so owner-only is the intended
    // posture — an existing world-readable file is tightened on its next write.
    try {
      deps.makeSettingsManager(cwd, "project").saveProjectSetting(key, value, cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `Error: ${message}`;
    }

    if (!isProjectTrusted(cwd, ctx?.projectTrusted)) {
      return `Saved ${key}. Only restricted settings apply until you trust this project.`;
    }
    return `Updated ${key} = ${JSON.stringify(value)}`;
  }

  return `Unknown action: ${action}. Use 'read' or 'write'.`;
}
