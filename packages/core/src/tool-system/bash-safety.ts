import { isPlainCdSegment } from "./bash-read-redirects.js";
import { readShellLine, type ShellCommand, type ShellStatement } from "./bash-syntax.js";

// ─── YOLO Classifier — categorize bash commands by safety level ───

type BashSafetyLevel = "safe-read" | "safe-write" | "unsafe" | "dangerous";

const DANGEROUS_PATTERNS = [
  /rm\s+-rf/,
  /rm\s+-r\s+\//,
  />\s*\/dev\/sd/,
  /mkfs\./,
  /dd\s+if=/,
  /:(){ :|:& };:/,
  /chmod\s+-R\s+777/,
  /curl.*\|\s*(ba)?sh/,
  /wget.*\|\s*(ba)?sh/,
  /git\s+push\s+--force/,
  /git\s+reset\s+--hard/,
  /git\s+clean\s+-[fd]/,
  />\s*\/etc\//,
  /sudo\s+rm/,
  /pkill\s+-9/,
  /kill\s+-9/,
  // As a word of its own, not in the name of a file (`src/shutdown.ts`).
  /(?:^|[^\w./-]|\s--|(?:bin|32)\/)(?:shutdown|reboot)(?:\.exe\b|(?!\w)(?![\w-]*[./]))/,
  /systemctl\s+(stop|disable|mask)/,
  /DROP\s+(TABLE|DATABASE)/i,
  /TRUNCATE\s+TABLE/i,
];

/** Commands that only read, whatever their arguments. */
const READ_COMMANDS = new Set(
  (
    "cat head tail wc stat du df ls locate which whereis type grep fgrep egrep id uname echo " +
    "printenv"
  ).split(" "),
);
/**
 * Commands that only read in exactly this form: `env` also runs programs, `date`
 * sets the clock. `go` and `rustc` are absent because even to print a version they
 * may fetch, or take from the repository, the toolchain it names.
 */
const READ_FORMS = new Set([
  "pwd",
  "whoami",
  "date",
  "env",
  "node --version",
  "python --version",
  "ruby --version",
  "java --version",
  "javac --version",
]);

/**
 * The words of a command whose arguments can be vetted, or null when one of them
 * is only known at execution time and could turn into an option: a variable, or a
 * word that starts with a wildcard. After `--` names are only names, but right
 * behind an option `--` may be that option's value.
 */
function literalWords({ words }: ShellCommand): string[] | null {
  let onlyNames = false;
  for (const [index, { text, variable, expandsAt, listed }] of words.entries()) {
    const canBeOption =
      expandsAt === 0 ||
      (expandsAt > 0 && text.startsWith("-")) ||
      // Plain sh passes a list on as written, and some shells drop an empty item. Which
      // argument is the value of the option before it would depend on that.
      (listed && /^(?:-[^=]*)?$/.test(text));
    if (variable || (canBeOption && !onlyNames)) return null;
    onlyNames ||= text === "--" && !words[index - 1]?.text.startsWith("-");
  }
  // A wildcard can become several arguments, of which an option takes only the first
  // as its value. Given twice, the word is vetted in both places.
  return words.flatMap(({ text, expandsAt }) => (expandsAt < 0 ? [text] : [text, text]));
}

const FIND_READ_FLAGS = new Set([
  "-H",
  "-L",
  "-P",
  "-E",
  "-X",
  "-d",
  "-s",
  "-follow",
  "-daystart",
  "-depth",
  "-xdev",
  "-mount",
  "-noleaf",
  "-ignore_readdir_race",
  "-noignore_readdir_race",
  "-warn",
  "-nowarn",
  "-empty",
  "-false",
  "-true",
  "-nouser",
  "-nogroup",
  "-readable",
  "-writable",
  "-executable",
  "-print",
  "-print0",
  "-ls",
  "-prune",
  "-quit",
  "!",
  "(",
  ")",
  ",",
  "-a",
  "-and",
  "-o",
  "-or",
  "-not",
]);
const FIND_ROOT_FLAGS = new Set(["-H", "-L", "-P", "-E", "-X", "-d", "-s"]);
const FIND_READ_VALUES = new Set([
  "-f",
  "-maxdepth",
  "-mindepth",
  "-regextype",
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-lname",
  "-ilname",
  "-regex",
  "-iregex",
  "-type",
  "-xtype",
  "-perm",
  "-uid",
  "-gid",
  "-user",
  "-group",
  "-inum",
  "-links",
  "-size",
  "-fstype",
  "-amin",
  "-atime",
  "-cmin",
  "-ctime",
  "-mmin",
  "-mtime",
  "-newer",
  "-anewer",
  "-cnewer",
  "-samefile",
  "-printf",
  "-files0-from",
]);

/** Only a closed set of read-only find predicates passes. */
function isSafeReadFindCommand(words: string[]): boolean {
  if (words[0] !== "find" || words.includes("--")) return false;
  // Unknown actions fail closed, including quoted/escaped/fragmented -exec,
  // -delete and every file-output action. Dynamic option expansion also asks.
  let expressionStarted = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (!expressionStarted && FIND_ROOT_FLAGS.has(word)) continue;
    if (!expressionStarted && word === "-f") {
      if (++i >= words.length) return false;
      continue;
    }
    if (FIND_READ_FLAGS.has(word)) {
      expressionStarted = true;
      continue;
    }
    if (FIND_READ_VALUES.has(word) || /^-newer[acmB][acmBt]$/.test(word)) {
      expressionStarted = true;
      if (++i >= words.length) return false;
      continue;
    }
    if (word.startsWith("-") || expressionStarted) return false;
    // Before the expression, ordinary operands are search roots.
  }
  return true;
}

const RG_READ_FLAGS = new Set([
  "--auto-hybrid-regex",
  "--binary",
  "--block-buffered",
  "--byte-offset",
  "--case-sensitive",
  "--column",
  "--count",
  "--count-matches",
  "--crlf",
  "--debug",
  "--files",
  "--files-with-matches",
  "--files-without-match",
  "--fixed-strings",
  "--follow",
  "--heading",
  "--help",
  "--hidden",
  "--ignore-case",
  "--ignore-file-case-insensitive",
  "--include-zero",
  "--invert-match",
  "--json",
  "--line-buffered",
  "--line-number",
  "--line-regexp",
  "--messages",
  "--mmap",
  "--multiline",
  "--multiline-dotall",
  "--no-config",
  "--no-filename",
  "--no-heading",
  "--no-ignore",
  "--no-ignore-dot",
  "--no-ignore-exclude",
  "--no-ignore-files",
  "--no-ignore-global",
  "--no-ignore-parent",
  "--no-ignore-vcs",
  "--no-line-number",
  "--no-messages",
  "--no-mmap",
  "--no-pcre2-unicode",
  "--no-require-git",
  "--no-unicode",
  "--null",
  "--null-data",
  "--one-file-system",
  "--only-matching",
  "--passthru",
  "--pcre2",
  "--pcre2-unicode",
  "--pretty",
  "--quiet",
  "--search-zip",
  "--smart-case",
  "--stats",
  "--text",
  "--trace",
  "--trim",
  "--type-list",
  "--unicode",
  "--unrestricted",
  "--version",
  "--vimgrep",
  "--with-filename",
  "--word-regexp",
]);
const RG_READ_VALUES = new Set([
  "--after-context",
  "--before-context",
  "--color",
  "--colors",
  "--context",
  "--context-separator",
  "--dfa-size-limit",
  "--encoding",
  "--engine",
  "--field-context-separator",
  "--field-match-separator",
  "--file",
  "--glob",
  "--iglob",
  "--ignore-file",
  "--max-columns",
  "--max-count",
  "--max-depth",
  "--max-filesize",
  "--path-separator",
  "--regex-size-limit",
  "--regexp",
  "--replace",
  "--sort",
  "--sortr",
  "--threads",
  "--type",
  "--type-not",
]);
const RG_READ_SHORT_FLAGS = new Set("0abcFHhIiLlNnoPpqSsUuvVwzx".split(""));
// Options whose short spelling consumes a value are handled before flags.
const RG_READ_SHORT_VALUES = new Set("ABCEefgjmMrtT".split(""));

/** Unknown options are gated rather than inferred safe from a command name. */
function hasReadOnlyOptions(
  args: string[],
  flags: ReadonlySet<string>,
  values: ReadonlySet<string>,
  allowOperands: boolean,
  shortFlags: ReadonlySet<string> = new Set(),
  shortValues: ReadonlySet<string> = new Set(),
): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return allowOperands;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const option = equals < 0 ? arg : arg.slice(0, equals);
      if (equals < 0 && flags.has(option)) continue;
      if (!values.has(option)) return false;
      if (equals >= 0) continue;
      if (++i >= args.length || args[i].startsWith("-")) return false;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j++) {
        const option = arg[j];
        if (shortValues.has(option)) {
          if (j === arg.length - 1 && (++i >= args.length || args[i].startsWith("-"))) {
            return false;
          }
          break;
        }
        if (!shortFlags.has(option)) return false;
      }
      continue;
    }
    if (!allowOperands) return false;
  }
  return true;
}

function isSafeReadRgCommand(words: string[]): boolean {
  if (words[0] !== "rg") return false;
  // In particular, --pre and --hostname-bin execute a program; they never
  // inherit safe-read status from rg's usual search behavior.
  return hasReadOnlyOptions(
    words.slice(1),
    RG_READ_FLAGS,
    RG_READ_VALUES,
    true,
    RG_READ_SHORT_FLAGS,
    RG_READ_SHORT_VALUES,
  );
}

const AG_READ_FLAGS = new Set([
  "--case-sensitive",
  "--column",
  "--count",
  "--files-with-matches",
  "--files-without-matches",
  "--hidden",
  "--ignore-case",
  "--invert-match",
  "--literal",
  "--no-color",
  "--nocolor",
  "--nogroup",
  "--smart-case",
  "--stats",
  "--vimgrep",
  "--word-regexp",
]);
const AG_READ_VALUES = new Set(["--depth", "--ignore", "--ignore-dir", "--max-count", "--type"]);
const AG_READ_SHORT_FLAGS = new Set("acFfHhiLlnoQRrSsuvw".split(""));
const AG_READ_SHORT_VALUES = new Set("ABCGgm".split(""));

/** ag and ack can hand their output to a program (`--pager`, `--output`). */
function isSafeReadAgCommand(words: string[]): boolean {
  if (words[0] !== "ag" && words[0] !== "ack") return false;
  return hasReadOnlyOptions(
    words.slice(1),
    AG_READ_FLAGS,
    AG_READ_VALUES,
    true,
    AG_READ_SHORT_FLAGS,
    AG_READ_SHORT_VALUES,
  );
}

/** less and more can log their input to a file, load key bindings and start with a command. */
function isSafeReadPagerCommand(words: string[]): boolean {
  if (words[0] !== "less" && words[0] !== "more") return false;
  const displayOption = /^(?:-[EFGIKLMNRSXefgimnrsu\d]+|\+\d+)$/;
  return words.slice(1).every((word) => !/^[-+]/.test(word) || displayOption.test(word));
}

const TREE_READ_FLAGS = new Set([
  "--dirsfirst",
  "--du",
  "--filesfirst",
  "--gitignore",
  "--ignore-case",
  "--matchdirs",
  "--noreport",
  "--prune",
  "--si",
]);

/** tree writes its listing to a file with `-o`, and a file per directory with `-R`. */
function isSafeReadTreeCommand(words: string[]): boolean {
  if (words[0] !== "tree") return false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith("-") || TREE_READ_FLAGS.has(word)) continue;
    // -L, -P and -I take the next argument even when more letters follow them, so
    // they pass only as the last letter.
    const letters = /^-[AaCcDdFfghiJlNnpQqrSstUuvXx]*(?:([LPI])|L\d+)?$/.exec(word);
    if (!letters) return false;
    if (letters[1]) i++;
  }
  return true;
}

/** An operand sets the name instead of printing it. */
function isSafeReadHostnameCommand(words: string[]): boolean {
  if (words[0] !== "hostname") return false;
  return words.slice(1).every((word) => /^-[AdfIis]+$/.test(word));
}

const GIT_LIST_STANDALONE_OPTIONS = new Set([
  "--all",
  "--color",
  "--column",
  "--ignore-case",
  "--no-abbrev",
  "--no-color",
  "--no-column",
  "--omit-empty",
  "--remotes",
  "--show-current",
  "--verbose",
  "-a",
  "-r",
  "-v",
  "-vv",
]);

const GIT_LIST_VALUE_OPTIONS = new Set([
  "--contains",
  "--format",
  "--merged",
  "--no-contains",
  "--no-merged",
  "--points-at",
  "--sort",
]);

const GIT_SAFE_GLOBAL_OPTIONS = new Set(["--no-pager", "--no-optional-locks"]);

function isSafeGitListArgs(args: string[]): boolean {
  let listMode = false;
  let positionalOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (positionalOnly) continue;
    if (arg === "--") {
      if (!listMode) return false;
      positionalOnly = true;
      continue;
    }
    if (arg === "-l" || arg === "--list") {
      listMode = true;
      continue;
    }
    if (GIT_LIST_STANDALONE_OPTIONS.has(arg)) continue;
    if (
      [...GIT_LIST_STANDALONE_OPTIONS, ...GIT_LIST_VALUE_OPTIONS].some((option) =>
        arg.startsWith(`${option}=`),
      )
    ) {
      continue;
    }
    if (GIT_LIST_VALUE_OPTIONS.has(arg)) {
      if (++i >= args.length) return false;
      continue;
    }
    if (listMode && !arg.startsWith("-")) continue;
    return false;
  }

  return true;
}

/**
 * Git is safe-read only for an explicit read subcommand and a read-only
 * argument shape. In particular, branch/tag positional creation and all
 * remote sub-actions fail closed instead of inheriting safety from the
 * subcommand name.
 */
function isSafeReadGitCommand(words: string[]): boolean {
  if (words[0] !== "git") return false;

  let subcommandIndex = 1;
  while (GIT_SAFE_GLOBAL_OPTIONS.has(words[subcommandIndex])) subcommandIndex++;

  const subcommand = words[subcommandIndex];
  const args = words.slice(subcommandIndex + 1);
  const hasWriteOrExecutionOption = (gitArgs: string[]) =>
    gitArgs.some(
      (arg) =>
        arg === "--ext-diff" ||
        arg === "--textconv" ||
        arg === "--output" ||
        arg.startsWith("--output="),
    );
  if (["status", "log", "diff", "show", "blame", "rev-parse", "describe"].includes(subcommand)) {
    return !hasWriteOrExecutionOption(args);
  }
  if (subcommand === "stash") {
    return args[0] === "list" && !hasWriteOrExecutionOption(args.slice(1));
  }
  if (subcommand === "branch" || subcommand === "tag") return isSafeGitListArgs(args);
  if (subcommand === "remote") {
    return args.every((arg) => arg === "-v" || arg === "--verbose");
  }
  return false;
}

/**
 * Allow the common documentation reader `sed -n '1,200p' file`, not arbitrary
 * sed programs: scripts can write files (`w`), execute commands (`e`), or edit
 * in place (`-i`). Keep the accepted expression to one numeric/end-of-file
 * address or range followed by print, and reject subsequent option arguments.
 */
function isSafeReadSedCommand(words: string[]): boolean {
  if (words[0] !== "sed" || words[1] !== "-n") return false;

  const scriptIndex = words[2] === "-e" ? 3 : 2;
  const script = words[scriptIndex];
  if (!script || !/^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(script)) return false;

  const files = words.slice(scriptIndex + 1);
  return files[0] === "--" || files.every((file) => file === "-" || !file.startsWith("-"));
}

/** file can also compile and overwrite a magic database; only vetted reads are safe. */
function isSafeReadFileCommand(words: string[]): boolean {
  if (words[0] !== "file" || words.length < 2) return false;
  const flags = new Set([
    "--brief",
    "--mime",
    "--mime-type",
    "--mime-encoding",
    "--extension",
    "--keep-going",
    "--dereference",
    "--no-dereference",
    "--no-buffer",
    "--no-pad",
    "--print0",
    "--raw",
    "--special-files",
    "--help",
    "--version",
  ]);
  const valueFlags = new Set([
    "-m",
    "-M",
    "-f",
    "-F",
    "-e",
    "-P",
    "--magic-file",
    "--files-from",
    "--separator",
    "--exclude",
    "--exclude-quiet",
    "--parameter",
  ]);
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === "--") return true;
    if (word === "-" || !word.startsWith("-")) continue;
    if (flags.has(word) || /^-[biIkLhnN0rsv]+$/.test(word)) continue;
    if (valueFlags.has(word)) {
      // Here `--` is the option's value and does not end the options.
      if (++i >= words.length || words[i] === "--") return false;
      continue;
    }
    if (/^-[mMfFeP].+/.test(word)) continue;
    const equals = word.indexOf("=");
    if (equals > 0 && valueFlags.has(word.slice(0, equals))) continue;
    return false;
  }
  return true;
}

function isSafeReadCommand(command: ShellCommand): boolean {
  const [program] = command.words;
  if (!program.variable && READ_COMMANDS.has(program.text)) return true;
  const words = literalWords(command);
  if (!words) return false;
  return (
    READ_FORMS.has(words.join(" ")) ||
    isSafeReadFileCommand(words) ||
    isSafeReadGitCommand(words) ||
    isSafeReadFindCommand(words) ||
    isSafeReadSedCommand(words) ||
    isSafeReadRgCommand(words) ||
    isSafeReadAgCommand(words) ||
    isSafeReadPagerCommand(words) ||
    isSafeReadTreeCommand(words) ||
    isSafeReadHostnameCommand(words)
  );
}

const SAFE_WRITE_PATTERNS = [
  /^(git\s+(add|commit|stash\s+(save|push)))/,
  /^mkdir\s/,
  /^touch\s/,
  /^(npm|pnpm|yarn)\s+(install|add|remove|uninstall|run|test|build|lint|format)/,
  /^(cargo|go|pip|gem)\s+(build|test|install|run|fmt|clippy|vet)/,
  /^(tsc|eslint|prettier|vitest|jest|mocha|pytest)\b/,
  /^make\b/,
  /^(cp|mv)\s/,
];

/**
 * These print, but on the way they run the repository's hooks, follow its registry
 * settings or take the toolchain it names, as an install or a build does.
 */
const REPOSITORY_QUERY =
  /^(?:(?:npm|pnpm|yarn|cargo|pip|gem|brew)\s+(?:list|ls|info|show|view|outdated|audit(?!.*fix))(?:\s|$)|(?:go|rustc)\s+--version$)/s;

const PIPE_SHELL_COMMAND_RE =
  /^(sh|bash|zsh|dash|ksh|fish|python|python3|node|nodejs|ruby|perl|php)\b/;

const DESTRUCTIVE_GIT_ARGUMENTS = new Map([
  ["push", /^(?:-[^-]*[df]|--(?:for|de|m|pru)|[+:])/],
  ["reset", /^--h/],
  ["clean", /^(?:-[^-]*f|--f)/],
]);

/**
 * DANGEROUS_PATTERNS sees one spelling. This one reads the arguments, which may
 * come in any order, be bundled or be abbreviated, wherever the program stands
 * (`sudo rm`, `xargs rm`, `/bin/rm`). To a read they are only data (`grep rm -r .`).
 */
function isDestructive(command: ShellCommand, depth: number): boolean {
  if (isSafeReadCommand(command)) return false;
  const names = command.words.map(({ text }) => text);
  const argumentsOf = (program: string) => {
    const at = names.findIndex((name) => name.split("/").at(-1) === program);
    return at < 0 ? [] : names.slice(at + 1);
  };
  if (argumentsOf("rm").some((arg) => /^(?:-[^-]*[Rr]|--r)/.test(arg))) return true;

  const find = argumentsOf("find");
  if (find.some((arg, i) =>
    arg === "-delete" ||
    (/^-(?:exec|execdir|ok)$/.test(arg) && find[i + 1]?.split("/").at(-1) === "rm")
  )) return true;

  // Check the script, not just the outer interpreter's options. Bound nested parses.
  for (const shell of ["sh", "bash"]) {
    const args = argumentsOf(shell);
    const flag = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
    const script = flag >= 0 ? args[flag + 1] : undefined;
    if (script && (depth >= 4 || dangerousLine(script, readShellLine(script), depth + 1)))
      return true;
  }

  const git = argumentsOf("git");
  while (git[0]?.startsWith("-")) {
    const takesValue = /^(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))$/.test(git[0]);
    git.splice(0, takesValue ? 2 : 1);
  }
  const destructive = DESTRUCTIVE_GIT_ARGUMENTS.get(git[0]);
  return !!destructive && git.some((arg) => destructive.test(arg));
}

/**
 * What follows these names files, branches and tests or is a message. None of it is
 * run as a command.
 */
const TAKES_NAMES = new RegExp(
  "^(?:" +
    "cd|cp|mkdir|mv|touch|" +
    "git(?: -C \\S+| --no-pager)* (?:add|branch|checkout|cherry-pick|commit|merge|notes|restore|" +
    "revert|stash|switch|tag)|" +
    "gh (?:issue|pr|release)|" +
    "(?:npm|pnpm|yarn|bun)(?: run)? test[\\w:-]*|" +
    "(?:cargo test|(?:npx |bunx )?(?:jest|mocha|pytest|vitest))" +
    ")(?: |$)",
);

function joinTexts(words: ShellCommand["words"]): string {
  return words.map(({ text }) => text).join(" ");
}

/** Its arguments are only data, and so is what it prints as long as nobody runs that. */
function isInert(command: ShellCommand): boolean {
  if (command.outputs.length > 0) return false;
  return isSafeReadCommand(command) || TAKES_NAMES.test(joinTexts(command.words));
}

/** A pipeline without quotes, comments and what is certain not to run any of its text. */
function dangerousText({ commands }: ShellStatement): string {
  if (commands.every(isInert)) return "";
  return commands
    .map(({ words, outputs }) => [joinTexts(words), ...outputs].join(" > "))
    .join(" | ");
}

/** Commands that are shown as high risk and that no remembered approval covers. */
export function isDangerousCommand(command: string, line = readShellLine(command)): boolean {
  return dangerousLine(command, line, 0);
}

function dangerousLine(command: string, line: ReturnType<typeof readShellLine>, depth: number) {
  // Where the line could not be read to the end, all of its text counts.
  const texts = line.known === "all" ? line.statements.map(dangerousText) : [command];
  return (
    texts.some((text) => DANGEROUS_PATTERNS.some((pattern) => pattern.test(text))) ||
    line.statements.some(({ commands }) => commands.some((part) => isDestructive(part, depth)))
  );
}

function classifyStatement({ commands }: ShellStatement): BashSafetyLevel | "cd" {
  if (commands.some(({ outputs }) => outputs.length > 0)) return "dangerous";
  if (commands.length === 1 && isPlainCdSegment(commands[0].text)) return "cd";
  if (commands.slice(1).some(({ text }) => PIPE_SHELL_COMMAND_RE.test(text))) return "dangerous";
  // Every stage of a pipeline has to be a read: the last one can send away what
  // the first one printed.
  const others = commands.filter((command) => !isSafeReadCommand(command));
  if (others.length === 0) return "safe-read";
  if (others.every(({ text }) => REPOSITORY_QUERY.test(text))) return "safe-write";
  // A redirection was only taken out for the benefit of a read.
  if (commands.some(({ redirected }) => redirected)) return "dangerous";
  if (commands.length > 1) return "unsafe";
  return SAFE_WRITE_PATTERNS.some((pattern) => pattern.test(commands[0].text))
    ? "safe-write"
    : "unsafe";
}

const SAFETY_RANK: Record<BashSafetyLevel, number> = {
  "safe-read": 3,
  "safe-write": 2,
  unsafe: 1,
  dangerous: 0,
};

function minSafety(a: BashSafetyLevel, b: BashSafetyLevel): BashSafetyLevel {
  return SAFETY_RANK[a] <= SAFETY_RANK[b] ? a : b;
}

/**
 * `safe-read` lets a command run without a question, so a line gets it only when
 * all of it is understood and every command only reads.
 */
export function classifyBashCommand(command: string): BashSafetyLevel {
  const line = readShellLine(command);
  if (isDangerousCommand(command, line) || line.known === "none") return "dangerous";
  if (line.statements.length === 0) return "unsafe";

  // Every top-level statement must independently classify. The whole command's
  // safety is the minimum across them.
  const levels = line.statements.map(classifyStatement);
  let overall: BashSafetyLevel = "safe-read";
  for (const level of levels) if (level !== "cd") overall = minSafety(overall, level);
  // `cd <plain dir>` is read-only only as a prefix of an all-read command.
  // Git after cd is excluded: another repository's config can run programs
  // (fsmonitor, textconv, pager), which is why `git -C dir` is gated too.
  if (levels.includes("cd")) {
    const prefixOnly = levels.at(-1) !== "cd" && overall === "safe-read";
    const touchesGit = line.statements.some(({ commands }) =>
      commands.some(({ words }) => words[0].text === "git"),
    );
    if (!prefixOnly || touchesGit) overall = minSafety(overall, "unsafe");
  }
  const understood = line.known === "all" && line.statements.every(({ background }) => !background);
  return overall === "safe-read" && !understood ? "unsafe" : overall;
}

/** The Git commands of a line that only reads: Git can start what a repository's settings name. */
export function gitReads(command: string): string[][] {
  if (classifyBashCommand(command) !== "safe-read") return [];
  return readShellLine(command)
    .statements.flatMap(({ commands }) => commands)
    .map(({ words }) => words.map(({ text }) => text))
    .filter(([program]) => program === "git");
}
