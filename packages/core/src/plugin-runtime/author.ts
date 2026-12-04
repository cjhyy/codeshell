import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { readBoundedJsonFile } from "../utils/file-mutex.js";
import { pluginInstallKey } from "../plugins/installedPlugins.js";
import { projectPluginSource } from "../plugins/installer/projectPluginSource.js";
import { PluginInstallError } from "../plugins/installer/types.js";
import { nativeManifestProblem } from "../plugins/native/approval.js";
import {
  isNativePluginName,
  NATIVE_PLUGIN_MANIFEST_FILE,
  readNativePluginManifest,
  type NativePluginManifest,
} from "../plugins/native/manifest.js";
import { validateNativeDeclarations } from "./module-adapter.js";
import { PluginProcess } from "./process.js";
import { MAX_PLUGIN_MESSAGE_BYTES, type NativeDeclarations } from "./protocol.js";

export async function initNativePlugin(directory: string): Promise<void> {
  const root = resolve(directory);
  const name = basename(root);
  if (!isNativePluginName(name))
    throw new PluginInstallError("Use a lowercase plugin directory name of up to 32 characters.");
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length)
    throw new PluginInstallError("Choose an empty directory for the new plugin.");
  const manifest = {
    schemaVersion: 2,
    apiVersion: 1,
    main: "plugin.mjs",
    contributes: { hooks: ["on_session_start"] },
  };
  const entry = [
    "export default {",
    "  setup(ctx) {",
    '    ctx.hooks.on("on_session_start", () => ({ messages: ["Plugin ready"] }));',
    "  },",
    "};",
    "",
  ].join("\n");
  await mkdir(join(root, dirname(NATIVE_PLUGIN_MANIFEST_FILE)));
  await writeFile(
    join(root, NATIVE_PLUGIN_MANIFEST_FILE),
    JSON.stringify(manifest, null, 2) + "\n",
    { flag: "wx" },
  );
  await writeFile(join(root, "plugin.mjs"), entry, { flag: "wx" });
}

function checkRegistrations(manifest: NativePluginManifest, actual: NativeDeclarations): void {
  const problem = validateNativeDeclarations(manifest, actual);
  if (problem) throw new PluginInstallError(problem);
  const registered = {
    hooks: actual.hooks.map((hook) => hook.event),
    tools: actual.tools.map((tool) => tool.name),
    presets: actual.presets.map((preset) => preset.name),
    context: actual.context.map((provider) => provider.name),
    promptSections: actual.promptSections.map((section) => section.name),
  };
  for (const key of Object.keys(registered) as Array<keyof typeof registered>) {
    const missing = manifest.contributes[key].filter((name) => !registered[key].includes(name));
    if (missing.length)
      throw new PluginInstallError(`Declared ${key} missing from setup: ${missing.join(", ")}`);
  }
  if (manifest.contributes.background && !actual.background)
    throw new PluginInstallError("Declared background effect missing from setup.");
}

/** Project the same files as an installation. Only the child imports the author's code. */
async function withAuthorPlugin<T>(
  directory: string,
  run: (child: PluginProcess, declarations: NativeDeclarations) => Promise<T> | T,
): Promise<T> {
  const source = await realpath(directory);
  const name = basename(source);
  if (!isNativePluginName(name))
    throw new PluginInstallError("Invalid native plugin directory name.");
  const installKey = pluginInstallKey(name, "local");
  const work = await mkdtemp(join(tmpdir(), "codeshell-plugin-author-"));
  const root = join(work, "plugin");
  let child: PluginProcess | undefined;
  try {
    await projectPluginSource(source, root, name);
    const read = readNativePluginManifest(root);
    if (read.kind !== "native")
      throw new PluginInstallError(
        read.kind === "invalid" ? read.error : "Expected a schemaVersion 2 native plugin manifest.",
      );
    const problem = nativeManifestProblem(installKey, read.manifest);
    if (problem) throw new PluginInstallError(problem.error);
    child = new PluginProcess({
      plugin: name,
      installKey,
      moduleId: name,
      root,
      main: read.manifest.main,
      apiVersion: read.manifest.apiVersion,
      hostKind: "plugin-author",
      dataDir: join(work, "data"),
      logFile: join(work, "plugin.log"),
      pidDir: join(work, "pids"),
    });
    const declarations = await child.start();
    checkRegistrations(read.manifest, declarations);
    return await run(child, declarations);
  } finally {
    try {
      await child?.stop();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}

export async function validateAuthorPlugin(directory: string): Promise<void> {
  await withAuthorPlugin(directory, () => {});
}

export async function replayAuthorPluginHook(
  directory: string,
  recording: string,
): Promise<unknown> {
  const raw = readBoundedJsonFile(recording, MAX_PLUGIN_MESSAGE_BYTES);
  if (!raw) throw new PluginInstallError("Expected a non-empty JSON event file.");
  const event = JSON.parse(raw);
  if (
    !event ||
    typeof event.name !== "string" ||
    !event.data ||
    typeof event.data !== "object" ||
    Array.isArray(event.data) ||
    typeof event.isSubAgent !== "boolean"
  ) {
    throw new PluginInstallError("Expected a recorded hook event with name, data and isSubAgent.");
  }
  return withAuthorPlugin(directory, (child, declarations) => {
    const hook = declarations.hooks.find((candidate) => candidate.event === event.name);
    if (!hook) throw new PluginInstallError(`Plugin has no handler for ${event.name}.`);
    return child.invoke("hook", hook.event, event, { timeoutMs: hook.timeoutMs });
  });
}
