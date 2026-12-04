import { watch, type FSWatcher } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pluginInstallKey } from "../plugins/installedPlugins.js";
import { installPluginFromPath } from "../plugins/installer/install.js";
import { updatePluginByName } from "../plugins/installer/update.js";
import { approvePlugin } from "../plugins/native/approval.js";
import { nativeModuleId } from "../plugins/native/manifest.js";
import { removeNativeSnapshots } from "../plugins/native/snapshot.js";
import { pluginTreeDigest } from "../plugins/pluginTreeDigest.js";
import { validateAuthorPlugin } from "./author.js";
import { NativePluginRuntime } from "./runtime.js";

export async function preview(source: string, signal: AbortSignal) {
  const identity = await lstat(source, { bigint: true });
  if (!identity.isDirectory()) throw new Error("Select a local plugin directory.");
  const name = basename(source);
  const key = pluginInstallKey(name, "local");
  const runtime = new NativePluginRuntime({
    hostKind: "plugin-author",
    baseModules: [],
    disabledPlugins: () => [],
    sessionCwd: () => source,
    liveGenerations: true,
    development: { installKey: key, log: (line) => process.stderr.write(line) },
  });
  let installed = false;
  let started = false;
  let digest: string | undefined;
  let watcher: FSWatcher | undefined;
  let notify: (() => void) | undefined;
  let dirty = true;
  const changed = () => {
    dirty = true;
    notify?.();
  };
  let watchError: Error | undefined;
  try {
    watcher = watch(source, { recursive: true }, changed);
    watcher.on("error", (error) => {
      watchError = error;
      changed();
    });
    signal.addEventListener("abort", changed);
    while (!signal.aborted) {
      if (!dirty)
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      notify = undefined;
      if (signal.aborted) break;
      if (watchError) throw watchError;
      if (installed) await delay(75);
      dirty = false;
      const current = await lstat(source, { bigint: true });
      if (
        current.dev !== identity.dev ||
        current.ino !== identity.ino ||
        (await realpath(source)) !== source
      ) {
        throw new Error(
          "The selected plugin directory was replaced. Start a preview for its new location.",
        );
      }
      try {
        const image = pluginTreeDigest(source);
        if (!image.ok) throw new Error(image.reason);
        if (image.digest === digest) continue;
        await validateAuthorPlugin(source);
        if (signal.aborted) break;
        digest = undefined;
        const now = new Date().toISOString();
        if (installed) await updatePluginByName(name, now, true);
        else {
          await installPluginFromPath(source, name, now);
          installed = true;
        }
        approvePlugin(key);
        if (started) await runtime.refresh();
        else {
          await runtime.start();
          started = true;
        }
        const status = runtime.status().find((plugin) => plugin.installKey === key);
        if (status?.state !== "running")
          throw new Error(
            status?.error ?? status?.lastError ?? status?.state ?? "Plugin did not load.",
          );
        digest = image.digest;
        console.log(`Preview ready: ${key} ${digest.slice(0, 12)}`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        if (!installed) console.error("Watching for a correction.");
      }
    }
  } finally {
    watcher?.close();
    signal.removeEventListener("abort", changed);
    await runtime.close();
    removeNativeSnapshots(nativeModuleId(name, key));
  }
}
