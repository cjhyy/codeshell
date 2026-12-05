import { fork } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { isNativePluginName } from "../plugins/native/manifest.js";
import { PluginInstallError } from "../plugins/installer/types.js";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildSandboxEnv } from "../runtime/spawn-common.js";

/** The preview owns a profile and a child host, so normal workbench plugins never execute here. */
export async function developAuthorPlugin(directory: string, signal: AbortSignal): Promise<void> {
  const root = await realpath(directory);
  if (!isNativePluginName(basename(root)))
    throw new PluginInstallError("Invalid native plugin directory name.");
  signal.throwIfAborted();
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const entry = fileURLToPath(new URL(`./author-dev-host${extension}`, import.meta.url));
  const host = fork(entry, [root], {
    cwd: tmpdir(),
    env: buildSandboxEnv(),
    execArgv: [],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const stop = () => {
    if (host.connected) host.disconnect();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      host.once("error", reject);
      host.once("exit", (code, killed) =>
        code === 0 ? resolve() : reject(new Error(`Plugin preview exited with ${killed ?? code}.`)),
      );
    });
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
