/**
 * The settings a project brings along take effect only once the user trusts it. The decisions
 * are the desktop app's, so each project is asked about once on this computer.
 */
import { existsSync, realpathSync } from "node:fs";
import { parse } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { codeShellHome, SessionManager } from "@cjhyy/code-shell-core";
import { isProjectTrusted, summarizeProjectTrust } from "@cjhyy/code-shell-core/internal";
import {
  readProjectTrust,
  setTrust,
  trustProjectForThisProcess,
} from "@cjhyy/code-shell-host/project-trust";
import { askProjectTrust } from "../ui/project-trust-question.js";
import { chatStore } from "../ui/store.js";
import { truncateToWidth } from "../ui/truncate.js";

export const TRUST_PROJECT_OPTION = [
  "--trust-project",
  "Use the project's own settings this time, without recording a decision",
] as const;

/** A name from a project's files, as plain text that stays on its line. */
export function plainName(name: string): string {
  return stripVTControlCharacters(name).replace(/\p{C}/gu, " ");
}

function count(amount: number, what: string): string[] {
  return amount ? [`${amount} ${what}${amount === 1 ? "" : "s"}`] : [];
}

function named(what: string, names: string[]): string[] {
  if (!names.length) return [];
  const shown = names.slice(0, 20).map((name) => truncateToWidth(plainName(name), 40));
  if (names.length > shown.length) shown.push(`${names.length - shown.length} more`);
  return [`${what}: ${shown.join(", ")}`];
}

/** What the project's own settings hold, one entry per kind. */
export function describeProjectSettings(directory: string): string[] {
  const summary = summarizeProjectTrust(directory);
  return [
    ...count(summary.hooks, "hook command"),
    ...named("MCP servers", summary.mcpServers),
    ...named("environment variables", [
      ...new Set([...summary.envKeys, ...summary.credentialEnvKeys]),
    ]),
    ...count(summary.permissionRules, "permission rule"),
    ...named("default permission", summary.defaultPermission ? [summary.defaultPermission] : []),
    ...named("model connections", summary.modelConnections),
    ...(summary.sandbox ? ["sandbox settings"] : []),
    ...(summary.credentialsWithoutAsking ? ["credentials used without asking"] : []),
    ...(summary.setupScripts ? ["setup scripts"] : []),
    ...named("plugins, skills and tools", summary.capabilities),
    ...named("panels", summary.panels),
    ...named("other settings", summary.otherSettings),
    ...named(
      "files that cannot be read",
      // Files for Claude Code and Codex are not CodeShell's settings.
      summary.unreadable.filter((file) => file.startsWith(".code-shell/")),
    ),
  ];
}

interface LeftOut {
  project: string;
  undecided: boolean;
  settings: string[];
}

/** The folder that holds the user's own settings, normally the home directory. */
function userFolder(): string | undefined {
  const { dir, base } = parse(codeShellHome());
  return base === ".code-shell" && existsSync(dir) ? realpathSync(dir) : undefined;
}

/** What the directory's project brings along that is not used, if anything. */
function leftOut(directory: string): LeftOut | undefined {
  if (isProjectTrusted(directory)) return undefined;
  const { project, level } = readProjectTrust(directory);
  const undecided = level === "unknown";
  if (project === userFolder()) {
    // Nobody else's settings are there, so there is nothing to decide.
    if (undecided) trustProjectForThisProcess(project);
    return undefined;
  }
  const settings = describeProjectSettings(directory);
  return settings.length ? { project, undecided, settings } : undefined;
}

function explain({ project, undecided, settings }: LeftOut, otherwise: string): string {
  const state = undecided ? "is not trusted yet" : "is set to view only";
  return (
    `${plainName(project)} ${state}, so its own settings are not used: ${settings.join("; ")}. ` +
    `To use them, run "code-shell trust" there${otherwise}.`
  );
}

/** The interactive terminal reads several settings only at launch. */
const START_AGAIN = " and start again";

/** Says which settings of the directory's project are not used, if any. */
export function leftOutNotice(directory: string): string | undefined {
  const left = leftOut(directory);
  return left && explain(left, START_AGAIN);
}

/** For a command that cannot ask: it runs without the settings and says so. */
export function applyProjectTrust(directory: string, trustProject?: boolean): void {
  if (trustProject) trustProjectForThisProcess(directory);
  const left = leftOut(directory);
  if (!left) return;
  const text = explain(left, ", or pass --trust-project for this time only");
  process.stderr.write(`code-shell: ${text}\n`);
}

/** For the interactive terminal, which asks. False when the user chose to leave. */
export async function confirmProjectTrust(
  directory: string,
  trustProject?: boolean,
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    applyProjectTrust(directory, trustProject);
    return true;
  }
  if (trustProject) trustProjectForThisProcess(directory);
  const left = leftOut(directory);
  if (!left) return true;
  if (!left.undecided) {
    chatStore.append({ type: "status", reason: explain(left, START_AGAIN) });
    return true;
  }
  const { project, settings } = left;
  const folder = realpathSync(directory);
  const answer = await askProjectTrust({
    project: plainName(project),
    worktree: folder === project ? undefined : plainName(folder),
    settings,
  });
  if (answer === "exit") return false;
  await setTrust(project, answer);
  return true;
}

/** `directory` when it is another folder than the current one, and still there. */
export function otherFolder(directory: string | undefined): string | undefined {
  return directory && directory !== process.cwd() && existsSync(directory) ? directory : undefined;
}

/** The folder of the session that is resumed, when that is another one. */
export function resumedElsewhere(
  sessionId: string | undefined,
  storageDir: string | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return otherFolder(new SessionManager(storageDir).readSessionMainRoot(sessionId));
}
