import { statSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import { readProjectTrust, setTrust } from "@cjhyy/code-shell-host/project-trust";
import { cliError, cliOk } from "../exit.js";
import { describeProjectSettings, plainName } from "../project-trust.js";

export function createTrustCommand(): Command {
  return new Command("trust")
    .description("Trust a project, so that its own settings in .code-shell take effect")
    .argument("[path]", "Project folder", ".")
    .option("--untrust", "Set the project to view only instead: its own settings are not used")
    .action(async (path: string, options: { untrust?: boolean }) => {
      const directory = resolve(path);
      if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        cliError(`Error: not a folder: ${directory}`);
        return;
      }
      const { project } = readProjectTrust(directory);
      await setTrust(project, options.untrust ? "untrusted" : "trusted");
      const settings = describeProjectSettings(directory);
      const own = settings.length ? `: ${settings.join("; ")}` : ", but it has none yet";
      cliOk(
        options.untrust
          ? `${plainName(project)} is now view only. Its own settings are not used.`
          : `${plainName(project)} is now trusted. Its own settings are used from the next start on${own}.`,
      );
    });
}
