import { defaultShellBinary } from "../runtime/spawn-common.js";
import { matchBenignRedirect } from "./bash-read-redirects.js";

/**
 * Reads a command line in the part of shell syntax that bash, zsh, sh and fish
 * agree on: words, quotes, `$NAME`, pipes, `&&` `||` `;` and newlines, comments,
 * and the read-only redirections of bash-read-redirects.ts.
 *
 * The user's own shell runs the line. A spelling the shells read differently is
 * not guessed at: `known` reports it, and the caller decides what that costs.
 */

/** The shells this syntax is common to. */
const SHARED_SYNTAX_SHELL = /(?:^|[\\/])(?:ba|z|da|a|k|fi)?sh(?:\.exe)?$/;
/**
 * Plain words, plain text in double quotes, pipes, `&&` and `||`: PowerShell, cmd,
 * csh and other shells with a syntax of their own read these alike too. To PowerShell
 * an argument that starts with a quote ends with it.
 */
const PLAIN_LINE = /^(?:[\w ./:=+|&-]|"[^"$`!%\\^\P{ASCII}\p{Cc}]*"(?=[ |&]|$))*$/u;

export interface ShellWord {
  /** The argument without quotes and escapes. Variables, wildcards and lists stay as written. */
  text: string;
  /** Holds a variable, whose value is only known when the line runs. */
  variable: boolean;
  /**
   * Where the first wildcard or `{a,b}` list stands in `text`, or -1. Such a word can
   * become several arguments, which share the text before it.
   */
  expandsAt: number;
}

export interface ShellCommand {
  /** The command as written, without comments and read-only redirections. */
  text: string;
  words: ShellWord[];
  /** Files read through `< file`. */
  inputs: string[];
  /** A read-only redirection was taken out of `text`. */
  redirected: boolean;
}

export interface ShellStatement {
  /** The statement as written. */
  text: string;
  /** The stages of a pipeline; a simple command has one. */
  commands: ShellCommand[];
  /** Ends in `&`. */
  background: boolean;
}

/**
 * How much of a line is in the shared syntax, from the most to the least:
 * - `all`: every part.
 * - `lists`: all but the arguments that a `{a,b}` turns into.
 * - `commands`: where each command starts and ends is certain, some argument is
 *   not (`$1`, `{1..3}`).
 * - `none`: not even that. `statements` is a best effort.
 */
const KNOWN = ["all", "lists", "commands", "none"] as const;

export interface ShellLine {
  statements: ShellStatement[];
  known: (typeof KNOWN)[number];
}

/** Words that open, divide or close a compound command, or define a function. */
const COMPOUND_WORDS = new Set(
  (
    "if then elif else fi for foreach while until do done case esac select repeat coproc " +
    "function begin end switch { }"
  ).split(" "),
);
/** Words the shell takes for itself before the program it runs. */
const PREFIX_WORDS = new Set("! time and or not command builtin exec noglob nocorrect".split(" "));

const VARIABLE = /\$(?:\?|[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/y;
/** Before these a `$` is an ordinary character: `"^foo$"`, `a$/b`. */
const AFTER_PLAIN_DOLLAR = /[\s"'\\%&),./:;<>|\]}]/;
/** `HEAD@{1}`, `v1.0^{commit}`: braces without a comma or a range stay as written. */
const REVISION_BRACES = /\{[\w-]*\}/y;
/** `*.{ts,tsx}` turns into several arguments, except in plain sh. `{name}<file` is no list. */
const BRACE_LIST = /\{[\w./*@:+-]*,[\w./*@:+,-]*\}/y;
/** The length limit keeps a line full of unclosed brackets cheap to read. */
const CHARACTER_CLASS = /\[[^\s'"\\$`(){}|&;<>#]{0,100}?\]/y;

const CONTROL = /[^\P{Cc}\t\n]/u;
/** Blank or invisible on screen, and to some shells the end of a word. */
const FOREIGN_BLANK = /[\s\p{Cc}\p{Cf}]/u;

function matchAt(pattern: RegExp, source: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(source)?.[0];
}

/** A word the shell takes itself, an option of one, or an assignment (`a=1`, `a[0]=1`). */
function precedesProgram({ text }: ShellWord): boolean {
  return PREFIX_WORDS.has(text) || /^(?:-|[^=]+=)/.test(text);
}

/** The program and its arguments. */
export function programWords({ words }: ShellCommand): ShellWord[] {
  // `exec -a name` takes one more word.
  const start = words.findIndex((word, i) => !precedesProgram(word) && words[i - 1]?.text !== "-a");
  return start < 0 ? [] : words.slice(start);
}

function emptyCommand(): ShellCommand {
  return { text: "", words: [], inputs: [], redirected: false };
}

export function readShellLine(source: string): ShellLine {
  const statements: ShellStatement[] = [];
  let known: ShellLine["known"] = "all";
  let statementStart = 0;
  let commands: ShellCommand[] = [];
  let command = emptyCommand();
  let hasProgram = false;
  let word = null as ShellWord | null;
  let wordQuoted = false;
  /** `|`, `&&` or `||` waits for the command on its right. */
  let pending = false;
  /** Only blanks came after a line continuation. */
  let continued = false;
  let i = 0;

  const unsure = (level: ShellLine["known"]) => {
    if (KNOWN.indexOf(level) > KNOWN.indexOf(known)) known = level;
  };
  /** Take `length` characters into the current word, where they mean `text`. */
  const read = (length: number, text = source.slice(i, i + length)): ShellWord => {
    word ??= { text: "", variable: false, expandsAt: -1 };
    word.text += text;
    command.text += source.slice(i, i + length);
    i += length;
    return word;
  };
  /** The same for a wildcard or a list. */
  const readExpansion = (length: number) => {
    const at = word?.text.length ?? 0;
    const expanding = read(length);
    if (expanding.expandsAt < 0) expanding.expandsAt = at;
  };
  const endWord = () => {
    if (!word) return;
    if (!hasProgram && !wordQuoted && COMPOUND_WORDS.has(word.text)) {
      unsure("none");
    } else {
      hasProgram ||= !precedesProgram(word);
      command.words.push(word);
    }
    word = null;
    wordQuoted = false;
  };
  const endCommand = (operator: string) => {
    endWord();
    if (command.words.length > 0) {
      commands.push({ ...command, text: command.text.trim() });
    } else if (pending || command.redirected || /[;&|]/.test(operator)) {
      unsure("none");
    }
    command = emptyCommand();
    hasProgram = false;
    pending = operator === "|" || operator === "||" || operator === "&&";
  };
  const endStatement = (operator: string) => {
    endCommand(operator);
    if (commands.length > 0) {
      const text = source.slice(statementStart, i).trim();
      statements.push({ text, commands, background: operator === "&" });
    }
    commands = [];
    i += operator.length;
    statementStart = i;
  };

  const readDollar = () => {
    const variable = matchAt(VARIABLE, source, i);
    if (variable) {
      read(variable.length).variable = true;
      // zsh and fish read `$NAME[...]` as an index.
      if (source[i] === "[") unsure("commands");
      return;
    }
    const next = source[i + 1] ?? " ";
    // A line continuation joins the `$` to what the next line starts with.
    if ("([{".includes(next) || source.startsWith("\\\n", i + 1)) unsure("none");
    else if (!AFTER_PLAIN_DOLLAR.test(next)) unsure("commands");
    read(1);
  };
  const readSingleQuoted = () => {
    const close = source.indexOf("'", i + 1);
    const end = close < 0 ? source.length : close;
    const text = source.slice(i + 1, end);
    // In fish a backslash before the quote keeps it open.
    const escaped = /(?:^|[^\\])(?:\\\\)*\\$/.test(text);
    if (close < 0 || escaped || CONTROL.test(text)) unsure("none");
    wordQuoted = true;
    read(end + 1 - i, text);
  };
  const readDoubleQuoted = () => {
    const start = i;
    wordQuoted = true;
    read(1, "");
    while (i < source.length && source[i] !== '"') {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === "$") {
        readDollar();
      } else if (ch !== "\\" || next === undefined) {
        if (ch === "`") unsure("none");
        read(1);
      } else if (next === "\n") {
        i += 2;
      } else {
        read(2, '"$`\\'.includes(next) ? next : ch + next);
      }
    }
    if (i >= source.length || CONTROL.test(source.slice(start, i))) unsure("none");
    read(1, "");
  };
  const readRedirection = () => {
    const redirect = matchBenignRedirect(source, i, word && !wordQuoted ? word.text : "");
    if (redirect) {
      const { end, fdPrefixLength, input } = redirect;
      if (fdPrefixLength > 0) word = null;
      endWord();
      command.text = `${command.text.slice(0, command.text.length - fdPrefixLength)} `;
      command.redirected = true;
      if (input !== undefined) command.inputs.push(input);
      i = end;
      return;
    }
    unsure("none");
    endWord();
    // The lines after `<<` are text for the command, not more commands. `<<<` takes a word.
    const operator = ["<<<", "<<"].find((text) => source.startsWith(text, i));
    const end = operator === "<<" ? source.length : i + (operator?.length ?? 1);
    command.text += source.slice(i, end);
    i = end;
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === " " || ch === "\t") {
      endWord();
      command.text += ch;
      i++;
      continue;
    }
    const afterContinuation = continued;
    continued = ch === "\\" && next === "\n";

    switch (ch) {
      case "\n":
        endWord();
        // After `|`, `&&` and `||` the command may follow on the next line.
        if (pending && command.words.length === 0 && !command.redirected) i++;
        else endStatement(ch);
        break;
      case ";":
        endStatement(ch);
        break;
      case "&":
        if (next === ">") readRedirection();
        else endStatement(next === "&" ? "&&" : "&");
        break;
      case "|":
        if (next === "|") {
          endStatement("||");
        } else {
          endCommand(ch);
          i++;
        }
        break;
      case "<":
      case ">":
        readRedirection();
        break;
      case "`":
      case "(":
      case ")":
        unsure("none");
        endStatement(ch);
        break;
      case "'":
        readSingleQuoted();
        break;
      case '"':
        readDoubleQuoted();
        break;
      case "$":
        // `$'...'` and `$"..."` have escape rules of their own.
        if (next === "'" || next === '"') unsure("none");
        readDollar();
        break;
      case "\\":
        if (continued) {
          i += 2;
          break;
        }
        if (next === undefined || CONTROL.test(next)) unsure("none");
        // fish turns `\n`, `\x2d` and the like into other characters.
        else if (/[A-Za-z0-9]/.test(next)) unsure("commands");
        wordQuoted = true;
        read(2, next ?? "");
        break;
      case "#":
        // After an escaped character fish starts a comment inside a word, and a
        // comment after a continuation joins the next line to this one.
        if (afterContinuation || source[i - 2] === "\\") unsure("none");
        if (word) read(1);
        else while (i < source.length && source[i] !== "\n") i++;
        break;
      case "*":
      case "?":
        readExpansion(1);
        break;
      case "[": {
        const characters = matchAt(CHARACTER_CLASS, source, i);
        if (characters) {
          readExpansion(characters.length);
          break;
        }
        // fish reads on to the `]`, over blanks and operators. `[` alone is a command.
        if (word || !/\s/.test(next ?? " ")) unsure("none");
        read(1);
        break;
      }
      case "{":
      case "}": {
        const list = matchAt(BRACE_LIST, source, i);
        const revision = /[@^]/.test(source[i - 1] ?? "") && matchAt(REVISION_BRACES, source, i);
        if (!revision) unsure(list ? "lists" : "commands");
        if (list) readExpansion(list.length);
        else read((revision || ch).length);
        break;
      }
      default:
        if (FOREIGN_BLANK.test(ch)) unsure("none");
        // Old fish redirects with `^` and `2^`, zsh replaces `=name` with the path
        // of that program, and `!name` recalls a command where history is on.
        else if (ch === "^" && (!word || (word.text.length <= 10 && /^\d+$/.test(word.text))))
          unsure("commands");
        else if (ch === "=" && !word && /[\w./-]/.test(next ?? "")) unsure("commands");
        else if (ch === "!" && !/[\s;|&]/.test(next ?? " ")) unsure("commands");
        read(1);
    }
  }
  endStatement("");
  if (!PLAIN_LINE.test(source.trim()) && !SHARED_SYNTAX_SHELL.test(defaultShellBinary())) {
    unsure("none");
  }
  return { statements, known };
}
