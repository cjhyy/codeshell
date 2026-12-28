import { visible } from "../../utils/terminal-text.js";
import { formatHookDiagnostic } from "./plugin-hook-diagnostics.js";
import { Command } from "commander";
import { PluginInstallError } from "@cjhyy/code-shell-core";
import {
  developAuthorPlugin,
  initNativePlugin,
  validateAuthorPlugin,
  replayAuthorPluginHook,
} from "@cjhyy/code-shell-core/internal/plugin-authoring";
import {
  pluginHookDiagnostics,
  installPluginFromPath,
  installPluginFromNpm,
  installPluginFromSource,
  parseSource,
  uninstallPluginByName,
  listInstalledPlugins,
  updatePluginByName,
} from "@cjhyy/code-shell-core/internal";

export function createPluginCommand(): Command {
  const plugin = new Command("plugin").description("Manage plugins (CC + Codex formats)");

  plugin
    .command("init")
    .description("Create a native plugin in an empty directory")
    .argument("[directory]", "Plugin directory", ".")
    .action((directory: string) =>
      runGuarded("plugin init", async () => {
        await initNativePlugin(directory);
        console.log(visible(`Created native plugin in ${directory}`));
      }),
    );
  plugin
    .command("dev")
    .description("Watch a local plugin in a private preview host with a loopback inspector")
    .argument("<directory>")
    .action(async (directory: string) => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      if (process.connected) process.once("disconnect", stop);
      try {
        await runGuarded("plugin dev", () => developAuthorPlugin(directory, controller.signal));
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        process.removeListener("disconnect", stop);
      }
    });
  plugin
    .command("validate")
    .description("Run local plugin setup and check its declarations")
    .argument("[directory]", "Plugin directory", ".")
    .action((directory: string) =>
      runGuarded("plugin validate", async () => {
        await validateAuthorPlugin(directory);
        console.log("Native plugin validated.");
      }),
    );
  plugin
    .command("test-hook")
    .description("Replay a recorded JSON event in a local plugin process")
    .argument("<directory>")
    .argument("<recording>")
    .action((directory: string, recording: string) =>
      runGuarded("plugin test-hook", async () => {
        const result = await replayAuthorPluginHook(directory, recording);
        console.log(JSON.stringify(result ?? null, null, 2));
      }),
    );

  plugin
    .command("install")
    .description(
      "Install from a local directory, git source, or public npm source (npm:package@version-or-tag)",
    )
    .argument("<source>", "Local path, git source, or public npm: source")
    .option("--name <name>", "Override the installed plugin name")
    .option(
      "--allow-unsafe-transport",
      "Allow http://, git://, or file:// plugin source transports",
    )
    .action(async (source: string, opts: { name?: string; allowUnsafeTransport?: boolean }) => {
      await runGuarded(`plugin install`, async () => {
        const parsed = parseSource(source, {
          allowUnsafeTransport: Boolean(opts.allowUnsafeTransport),
        });
        const name =
          opts.name ?? (parsed.kind === "local" ? basenameOf(parsed.path) : parsed.inferredName);
        const ts = new Date().toISOString();
        if (parsed.kind === "npm") {
          const result = await installPluginFromNpm(parsed, name, ts);
          console.log(
            visible(`Installed '${result.name}' v${result.resolution.resolvedVersion} from public npm → ${result.dir}`),
          );
          for (const item of pluginHookDiagnostics(result.dir).hookDiagnostics ?? [])
            console.warn(visible(formatHookDiagnostic(item)));
          return;
        }
        const dir =
          parsed.kind === "local"
            ? await installPluginFromPath(parsed.path, name, ts)
            : await installPluginFromSource(parsed, name, ts);
        console.log(visible(`Installed '${name}' → ${dir}`));
        for (const item of pluginHookDiagnostics(dir).hookDiagnostics ?? [])
          console.warn(visible(formatHookDiagnostic(item)));
      });
    });

  plugin
    .command("list")
    .description("List installed plugins")
    .action(() => {
      const rows = listInstalledPlugins();
      if (rows.length === 0) {
        console.log("No plugins installed.");
        return;
      }
      for (const r of rows) {
        console.log(visible(`${r.name}  [${r.format}]  v${r.version ?? "?"}  ${r.source}`));
      }
    });

  plugin
    .command("update")
    .description("Re-install a plugin from its source if changed")
    .argument("<name>", "Installed plugin name")
    .option("--force", "Reinstall even if unchanged")
    .action(async (name: string, opts: { force?: boolean }) => {
      await runGuarded(`update`, async () => {
        const r = await updatePluginByName(name, new Date().toISOString(), Boolean(opts.force));
        console.log(visible(r.updated ? `Updated '${name}'` : `'${name}': ${r.reason}`));
        for (const item of r.hookDiagnostics ?? []) console.warn(visible(formatHookDiagnostic(item)));
      });
    });

  plugin
    .command("uninstall")
    .description("Remove an installed plugin")
    .argument("<name>", "Installed plugin name")
    .action(async (name: string) => {
      await runGuarded(`uninstall`, () => {
        uninstallPluginByName(name);
        console.log(visible(`Uninstalled '${name}'`));
      });
    });

  return plugin;
}

/** Run an installer action, turning PluginInstallError into a clean exit. */
async function runGuarded(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof PluginInstallError) {
      console.error(visible(`${label} failed: ${err.message}`));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

function basenameOf(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}
