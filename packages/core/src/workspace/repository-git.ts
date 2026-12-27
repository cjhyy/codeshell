/**
 * Git in a project the user may not trust.
 *
 * A repository keeps settings of its own, and some of them name programs that
 * Git starts to read files. They belong to whoever made the folder. Until the
 * project is trusted no such program may start: every command gets the options
 * and the environment below, and because no option turns off programs that are
 * configured by name, a command that reads files runs only in a repository
 * whose settings name none.
 */
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { isProjectTrusted } from "../settings/project-trust.js";
import { resolveGit } from "../utils/exec.js";

/** Settings that must not come from the repository, as options before a subcommand. */
export const HARDENED_GIT_OPTIONS: readonly string[] = [
  "core.fsmonitor=false",
  "core.hooksPath=" + devNull,
  "core.pager=cat",
  "core.untrackedCache=false",
  // Showing a signature takes a program, and the repository could choose which.
  "format.pretty=medium",
  "log.showSignature=false",
  "protocol.allow=never",
  "submodule.recurse=false",
].flatMap((setting) => ["-c", setting]);

/** The environment of this process, except that Git's own variables only forbid. */
export function hardenedGitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Git was not run because the settings of an untrusted repository name a program. */
export class RepositoryProgramsError extends Error {
  constructor() {
    super(
      "This folder's own Git configuration runs programs. Trust the project to let Git read its files.",
    );
    this.name = "RepositoryProgramsError";
  }
}

type Judge = (name: string, value: string, subsection: string) => boolean;

function oneOf(names: string): (name: string) => boolean {
  const known = new Set(names.trim().split(/\s+/));
  return (name) => known.has(name);
}

const isBoolean = (value: string) => /^(?:true|yes|on|false|no|off|\d*)$/i.test(value);

const plainCore = oneOf(`
  abbrev alternaterefsprefixes attributesfile autocrlf bare bigfilethreshold checkroundtripencoding
  checkstat commentchar commentstring commitgraph compression configwritelocktimeoutms createobject
  deltabasecachelimit eol excludesfile filemode filesreflocktimeout fscache fsmonitorhookversion
  fsync fsyncmethod fsyncobjectfiles hidedotfiles hookspath ignorecase ignorestat longpaths
  logallrefupdates loosecompression maxtreedepth multipackindex notesref packedgitlimit
  packedgitwindowsize packedrefstimeout precomposeunicode prefersymlinkrefs preloadindex protecthfs
  protectntfs quotepath repositoryformatversion restrictinheritedhandles safecrlf sharedrepository
  sparsecheckout sparsecheckoutcone splitindex symlinks trustctime trustfolderstat unsetenvvars
  untrackedcache usebuiltinfsmonitor usereplacerefs warnambiguousrefs whitespace worktree`);

const plainDiff = oneOf(`
  algorithm autorefreshindex colormoved colormovedws context dirstat dstprefix guitool
  ignoresubmodules indentheuristic interhunkcontext mnemonicprefix noprefix orderfile relative
  renamelimit renames srcprefix statgraphwidth statnamewidth suppressblankempty tool trustexitcode
  wordregex wserrorhighlight`);

const plainDiffDriver = oneOf(`
  algorithm binary cachetextconv funcname trustexitcode wordregex xfuncname`);

const plainMerge = oneOf(`
  autostash branchdesc conflictstyle defaulttoupstream directoryrenames ff guitool log renamelimit
  renames renormalize stat suppressdest tool verbosity verifysignatures`);

const plainMergeDriver = oneOf("name recursive");

const plainCredential = oneOf(`
  credentialstore interactive protectprotocol provider sanitizeprompt usehttppath username validate`);

/**
 * For every section where a setting can name a program: whether this one does
 * not. A name that is missing here counts as a program, so a setting that a
 * newer Git adds is not mistaken for a harmless one.
 */
const NAMES_NO_PROGRAM = new Map<string, Judge>([
  ["alias", (_name, value) => !value.startsWith("!")],
  ["browser", () => false],
  [
    "core",
    (name, value) =>
      name === "fsmonitor"
        ? isBoolean(value)
        : name === "pager"
          ? value === "" || value === "cat"
          : plainCore(name),
  ],
  ["credential", (name, value) => (name === "helper" ? value === "" : plainCredential(name))],
  [
    "diff",
    (name, value, driver) =>
      driver
        ? plainDiffDriver(name)
        : // This format has Git run in every submodule, also in one whose files are gone.
          plainDiff(name) || (name === "submodule" && value !== "diff"),
  ],
  ["filter", oneOf("required")],
  ["gpg", oneOf("allowedsignersfile format mintrustlevel revocationfile")],
  ["hook", oneOf("enabled event")],
  // The condition may hold only for the worktree or branch that a command creates.
  ["includeif", () => false],
  ["lfs", (_name, _value, kind) => !/^(?:customtransfer|extension)\./.test(kind)],
  // Any subcommand with --help shows a manual page.
  ["man", oneOf("viewer")],
  ["merge", (name, _value, driver) => (driver ? plainMergeDriver(name) : plainMerge(name))],
  ["pager", (_name, value) => isBoolean(value)],
  [
    "protocol",
    (name, value, transport) =>
      name === "version" || value === "never" || /^(?:file|git|https?|ssh)$/.test(transport),
  ],
  ["remote", (name) => !/^(?:receivepack|uploadpack|vcs)$/.test(name)],
]);

/** Reads what `git config --null --list --show-scope` prints; included files are part of it. */
function namesProgram(listing: string): boolean {
  const fields = listing.split("\0");
  for (let at = 0; at + 1 < fields.length; at += 2) {
    // The other scopes belong to the user, the machine or Git itself.
    if (fields[at] !== "local" && fields[at] !== "worktree") continue;
    const setting = fields[at + 1]!;
    const end = setting.indexOf("\n");
    const key = end < 0 ? setting : setting.slice(0, end);
    // Written without a value, a setting is true.
    const value = end < 0 ? "true" : setting.slice(end + 1);
    const section = key.slice(0, key.indexOf("."));
    const name = key.slice(key.lastIndexOf(".") + 1);
    const subsection = key.slice(section.length + 1, -name.length - 1);
    if (NAMES_NO_PROGRAM.get(section)?.(name, value, subsection) === false) return true;
  }
  return false;
}

/** On Windows a hook may also be an .exe file. */
function hookRuns(path: string): boolean {
  return [path, path + ".exe"].some((file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

interface Reach {
  /** The command also reads the submodules that are checked out, each with its own settings. */
  submodules: boolean;
  /** The command runs without the options above, so an updated index starts a hook. */
  hooks: boolean;
}

/** Yields the Git commands whose output decides whether a program could start. */
function* startsProgram(
  cwd: string,
  reach: Reach,
): Generator<{ cwd: string; args: string[] }, boolean, string> {
  const repositories = [cwd];
  // Grows while it is read, by the submodules of each repository.
  for (const repository of repositories) {
    const settings = yield {
      cwd: repository,
      args: ["config", "--null", "--list", "--show-scope"],
    };
    if (namesProgram(settings)) return true;
    if (reach.hooks) {
      const hook = yield {
        cwd: repository,
        args: ["rev-parse", "--git-path", "hooks/post-index-change"],
      };
      if (hookRuns(resolve(repository, hook.replace(/\r?\n$/, "")))) return true;
    }
    if (!reach.submodules) continue;
    const index = yield {
      cwd: repository,
      args: [...HARDENED_GIT_OPTIONS, "ls-files", "--stage", "-z", "--", ":/"],
    };
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = resolve(repository, entry.slice(entry.indexOf("\t") + 1));
      if (!repositories.includes(submodule) && existsSync(join(submodule, ".git")))
        repositories.push(submodule);
    }
  }
  return false;
}

const execFileAsync = promisify(execFile);
const inspectionOptions = () =>
  ({
    encoding: "utf8",
    env: hardenedGitEnvironment(),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10_000,
    windowsHide: true,
  }) as const;

async function inspect(cwd: string, reach: Reach): Promise<boolean> {
  const steps = startsProgram(cwd, reach);
  let step = steps.next();
  while (!step.done) {
    const options = { ...inspectionOptions(), cwd: step.value.cwd };
    step = steps.next((await execFileAsync(resolveGit(), step.value.args, options)).stdout);
  }
  return step.value;
}

function inspectSync(cwd: string, reach: Reach): boolean {
  const steps = startsProgram(cwd, reach);
  let step = steps.next();
  while (!step.done) {
    const options = { ...inspectionOptions(), cwd: step.value.cwd };
    step = steps.next(execFileSync(resolveGit(), step.value.args, { ...options, stdio: "pipe" }));
  }
  return step.value;
}

/** Subcommands that only read refs and stored versions: no file of the work tree, no hook. */
const HISTORY_COMMANDS = new Set([
  "cat-file",
  "log",
  "merge-base",
  "rev-list",
  "rev-parse",
  "show",
  "show-ref",
  "symbolic-ref",
]);

function readsOnlyHistory(command: string, [first = ""]: readonly string[]): boolean {
  if (command === "branch") return /^--(?:show-current|list|format=.*)$/.test(first);
  if (command === "worktree") return ["list", "lock", "unlock"].includes(first);
  return HISTORY_COMMANDS.has(command);
}

/** The command as an untrusted project gets it, and where it may meet a program. */
function harden(args: readonly string[]): { args: string[]; reach: Reach | undefined } {
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-c" ? 2 : 1;
  const [command = "", ...rest] = args.slice(at);
  const added: string[] = [];
  if (["diff", "log", "show"].includes(command))
    added.push("--no-ext-diff", "--no-textconv", "--submodule=short");
  // Still tells which commit a submodule is at, without looking into it.
  const staysOutside =
    ["diff", "status"].includes(command) &&
    !rest.some((option) => option.startsWith("--ignore-submodules"));
  if (staysOutside) added.push("--ignore-submodules=dirty");
  return {
    args: [...args.slice(0, at), ...HARDENED_GIT_OPTIONS, command, ...added, ...rest],
    reach: readsOnlyHistory(command, rest)
      ? undefined
      : { submodules: !staysOutside && command !== "ls-files", hooks: false },
  };
}

export interface GitInvocation {
  /** The Git to start. On Windows its full path: a bare name is looked up in the folder first. */
  file: string;
  args: string[];
  /** Undefined: the environment of this process. */
  env?: NodeJS.ProcessEnv;
}

/**
 * How to run a Git command in `cwd`: unchanged in a trusted project, hardened
 * in any other. Throws a RepositoryProgramsError instead when it reads files
 * and the repository names a program. `trusted` is a run's own decision.
 */
export async function repositoryGit(
  cwd: string,
  args: readonly string[],
  trusted?: boolean,
): Promise<GitInvocation> {
  if (isProjectTrusted(cwd, trusted)) return { file: resolveGit(), args: [...args] };
  const hardened = harden(args);
  if (hardened.reach && (await inspect(cwd, hardened.reach))) throw new RepositoryProgramsError();
  return { file: resolveGit(), args: hardened.args, env: hardenedGitEnvironment() };
}

/** {@link repositoryGit} for callers that cannot wait. */
export function repositoryGitSync(
  cwd: string,
  args: readonly string[],
  trusted?: boolean,
): GitInvocation {
  if (isProjectTrusted(cwd, trusted)) return { file: resolveGit(), args: [...args] };
  const hardened = harden(args);
  if (hardened.reach && inspectSync(cwd, hardened.reach)) throw new RepositoryProgramsError();
  return { file: resolveGit(), args: hardened.args, env: hardenedGitEnvironment() };
}

/**
 * Whether reading `cwd` with ordinary Git commands, such as a model types,
 * could start a program that the repository names. Yes when that cannot be told.
 */
export async function repositoryStartsPrograms(
  cwd: string,
  commands: readonly (readonly string[])[],
): Promise<boolean> {
  try {
    const options = { ...inspectionOptions(), cwd };
    await execFileAsync(resolveGit(), ["rev-parse", "--git-dir"], options);
  } catch (error) {
    // 128: Git opens no repository here, for this command or any other.
    return (error as { code?: unknown }).code !== 128;
  }
  // The same as the diff.submodule setting. Git also takes a shortened option name.
  const entersSubmodules = (word: string) => /^--.*=diff$/.test(word);
  if (commands.some((words) => words.some(entersSubmodules))) return true;
  return inspect(cwd, { submodules: true, hooks: true }).catch(() => true);
}
