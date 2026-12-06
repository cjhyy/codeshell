import {
  CLI_LINK_PROVIDERS,
  createCliLinkProviderRuntime,
  type CliLinkCommandRunner,
  type CliLinkProviderId,
} from "@cjhyy/code-shell-link";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getLocalLinkProvider } from "./providers.js";
import type { LocalLinkValidationResult } from "./types.js";
import { isBrokenPipeError, killChildTree } from "../runtime/spawn-common.js";

export type {
  CliLinkProviderId,
  CliLinkStatus,
  CliLinkCommandResult,
  CliLinkRunOptions,
  CliLinkCommandRunner,
} from "@cjhyy/code-shell-link";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

/** App-private CLI location. It never mutates the user's system PATH. */
export function managedLinkCliPath(providerId: CliLinkProviderId): string {
  const base =
    process.env.CODESHELL_LINK_CLI_DIR ??
    join(process.env.HOME ?? homedir(), ".code-shell", "tools", "link-cli");
  const executable = `${CLI_LINK_PROVIDERS[providerId].command}${process.platform === "win32" ? ".exe" : ""}`;
  return join(base, providerId, executable);
}

export function resolveLinkCliExecutable(
  providerId: CliLinkProviderId,
  fallbackCommand: string = CLI_LINK_PROVIDERS[providerId].command,
): string {
  const managed = managedLinkCliPath(providerId);
  return existsSync(managed) ? managed : fallbackCommand;
}

export const runCliLinkCommand: CliLinkCommandRunner = (providerId, command, args, options) =>
  new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    const env = { ...process.env };
    for (const name of CLI_LINK_PROVIDERS[providerId].tokenEnv) delete env[name];
    const child = execFile(
      resolveLinkCliExecutable(providerId, command),
      args,
      {
        cwd: options.cwd,
        env,
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        // A CLI that exits 0 before reading its input (already logged in, say)
        // succeeded; only a failed or killed run reports the pipe error.
        const inputFailure = !error && isBrokenPipeError(inputError) ? undefined : inputError;
        const failure = error && options.signal?.aborted ? error : (inputFailure ?? error);
        if (failure) {
          Object.assign(failure, { stdout, stderr });
          reject(failure);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
    const onInputError = (error: Error): void => {
      if (inputError) return;
      inputError = error;
      killChildTree(child, 1000);
    };
    child.stdin?.on("error", onInputError);
    // API calls consume a complete JSON body and must see EOF. Browser/device
    // login is different: gh/glab prompt before opening the browser and some
    // versions of Vercel first present a default login method. Feed one Enter
    // below, but keep the pipe alive so those CLIs do not fail immediately with
    // EOF while the browser authorization is still in progress.
    try {
      if (options.input !== undefined) child.stdin?.write(options.input);
      if (!options.keepStdinOpen) child.stdin?.end();
    } catch (error) {
      onInputError(error as Error);
    }
  });

const runtime = createCliLinkProviderRuntime({
  run: runCliLinkCommand,
  provider: getLocalLinkProvider,
  decodeBase64Utf8: (input) => Buffer.from(input, "base64").toString("utf8"),
});

export const { assertCliLinkAccount, getCliLinkStatus, executeCliLinkAction, isCliLinkProvider } =
  runtime;

export const connectCliLink: (
  providerId: CliLinkProviderId,
  options: { cwd?: string; signal?: AbortSignal; loginIfNeeded: boolean },
  run?: CliLinkCommandRunner,
) => Promise<LocalLinkValidationResult> = runtime.connectCliLink;
