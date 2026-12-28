import { defaultShellBinary } from "../runtime/spawn-common.js";
import { matchRedirect } from "./bash-read-redirects.js";

/**
 * Reads a command line in the part of shell syntax that bash, zsh, sh and fish
 * agree on: words, quotes, `$NAME`, `{a,b}`, pipes, `&&` `||` `;` and newlines,
 * comments, and the redirections of bash-read-redirects.ts.
 *
 * The user's own shell runs the line. A spelling it may read differently is not
 * guessed at: `known` reports it, and the caller decides what that costs.
 */

/** The shells this syntax is common to. */
const SHARED_SYNTAX_SHELL = /^(?:ba|z|da|a|k|fi)?sh$/;
/**
 * Plain words, plain text in double quotes, pipes, `&&` and `||`: PowerShell, cmd,
 * csh and other shells with a syntax of their own read these alike too. To PowerShell
 * an argument that starts with a quote ends with it.
 */
const PLAIN_LINE = /^(?:[\w ./:=+|&-]|"[^"$`!%\\^\P{ASCII}\p{Cc}]*"(?=[ |&]|$))*$/u;

export interface ShellWord {
  /**
   * The argument without quotes and escapes. Variables and wildcards stay as written,
   * except that `${NAME:-a}` is `a`.
   */
  text: string;
  /** Holds a variable, whose value is only known when the line runs. */
  variable: boolean;
  /**
   * Where the first wildcard stands in `text`, or -1. Such a word can become several
   * arguments, which share the text before it.
   */
  expandsAt: number;
  /** One of the words `{a,b}` or `{1..3}` stands for. Plain sh passes those on as written. */
  listed: boolean;
  /** Where the word ends in the text of its command. */
  end: number;
}

export interface ShellCommand {
  /** The command as written, without comments and redirections. */
  text: string;
  words: ShellWord[];
  /** Files read through `< file`. */
  inputs: string[];
  /** Files written through `> file`. */
  outputs: string[];
  /** A redirection was taken out of `text`. */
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
 * - `commands`: where each command starts and ends is certain, some argument is
 *   not (`{a..c}`, `$NAME[1]`).
 * - `none`: not even that. `statements` is a best effort.
 */
const KNOWN = ["all", "commands", "none"] as const;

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
/** Their options whose meaning is certain. Another may take the word after it as its value. */
const PREFIX_OPTIONS =
  /^(?:exec -(?:a|[cl]+)|command -[pvV]+|time -p|(?:exec|command|builtin|time) --)$/;

const VARIABLE = /\$(?:[?$!#@*\d-]|[A-Za-z_]\w*|\{[A-Za-z_]\w*(?::?[-+?][\w./:@%+,=~-]*)?\})/y;
/** Before these a `$` is an ordinary character: `"^foo$"`, `a$/b`. */
const AFTER_PLAIN_DOLLAR = /[\s"'\\%&),./:;<>|\]}]/;
/** Braces without a comma or a range stay as written: `{}`, `{name}`, `HEAD@{1}`, `{{.ID}}`. */
const PLAIN_BRACES = /\{(?:[\w.:/%@+=!~-]*|\{[\w.:/%@+=!~-]*\})\}/y;
/** Items made of these are read alike by every shell that has lists, except for a range. */
const LIST_TEXT = /[\w./*@:+-]+/y;
const RANGE = /\w\.\.[\w+-]/;
/** bash and zsh disagree about leading zeros. */
const NUMBER_RANGE = /\{(?:0|[1-9]\d{0,4})\.\.(?:0|[1-9]\d{0,4})\}/y;
/** Lists multiply: a short line can stand for any number of words, and any amount of text. */
const MAX_LISTED = 100;
const MAX_LISTED_TEXT = 10_000;
/** The length limit keeps a line full of unclosed brackets cheap to read. */
const CHARACTER_CLASS = /\[[^\s'"\\$`(){}|&;<>#]{0,100}?\]/y;

/** Behind the file of a redirection: the command has no more words. */
function endsCommand(source: string, index: number): boolean {
  while (source[index] === " " || source[index] === "\t") index++;
  return index === source.length || "\n;&|#".includes(source[index]);
}

const CONTROL = /[^\P{Cc}\t\n]/u;
/** Blank or invisible on screen, and to some shells the end of a word. */
const FOREIGN_BLANK = /[\s\p{Cc}\p{Cf}]/u;

function matchAt(pattern: RegExp, source: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(source)?.[0];
}

function emptyWord(): ShellWord {
  return { text: "", variable: false, expandsAt: -1, listed: false, end: 0 };
}

function joinWords(start: ShellWord, rest: ShellWord): ShellWord {
  const wildcard = rest.expandsAt < 0 ? -1 : start.text.length + rest.expandsAt;
  return {
    text: start.text + rest.text,
    variable: start.variable || rest.variable,
    expandsAt: start.expandsAt < 0 ? wildcard : start.expandsAt,
    listed: start.listed || rest.listed,
    end: rest.end,
  };
}

interface WordList {
  items: string[];
  /** Just past the closing brace. */
  end: number;
}

/** The list that opens at `index`. Its items may hold such lists as well. */
function readList(source: string, index: number, depth = 0): WordList | undefined {
  const range = matchAt(NUMBER_RANGE, source, index);
  if (range) {
    const [from, to] = range.slice(1, -1).split("..").map(Number);
    const length = Math.abs(to - from) + 1;
    if (length > MAX_LISTED) return undefined;
    const items = Array.from({ length }, (_, n) => String(from < to ? from + n : from - n));
    return { items, end: index + range.length };
  }
  const items: string[] = [];
  // The item being read; a list inside makes it several.
  let item = [""];
  let i = index + 1;
  for (;;) {
    const text = matchAt(LIST_TEXT, source, i) ?? "";
    if (RANGE.test(text)) return undefined;
    item = item.map((start) => start + text);
    i += text.length;
    const next = source[i];
    if (next === "{") {
      const inner = depth < 3 ? readList(source, i, depth + 1) : undefined;
      if (!inner || item.length * inner.items.length > MAX_LISTED) return undefined;
      item = item.flatMap((start) => inner.items.map((rest) => start + rest));
      i = inner.end;
    } else if (next === "," || (next === "}" && items.length > 0)) {
      items.push(...item);
      i++;
      if (items.length > MAX_LISTED) return undefined;
      if (next === "}") return { items, end: i };
      item = [""];
    } else {
      return undefined;
    }
  }
}

/**
 * A word the shell takes itself, an option of one, the name after `exec -a`, or an
 * assignment (`a=1`, `a[0]=1`).
 */
function precedesProgram({ text }: ShellWord, previous: ShellWord | undefined): boolean {
  return PREFIX_WORDS.has(text) || /^(?:-|[^=]+=)/.test(text) || previous?.text === "-a";
}

/** The program and its arguments. */
export function programWords({ words }: ShellCommand): ShellWord[] {
  const start = words.findIndex((word, i) => !precedesProgram(word, words[i - 1]));
  return start < 0 ? [] : words.slice(start);
}

/**
 * How a command starts, as written: `head` ends with the name of its program and
 * `before` ahead of it. `LC_ALL=C sort a` gives `LC_ALL=C sort` and `LC_ALL=C`.
 */
export function commandHead(command: ShellCommand): { before: string; head: string } | undefined {
  const [program] = programWords(command);
  if (!program) return undefined;
  const previous = command.words[command.words.indexOf(program) - 1];
  return {
    before: command.text.slice(0, previous?.end ?? 0),
    head: command.text.slice(0, program.end),
  };
}

function emptyCommand(): ShellCommand {
  return { text: "", words: [], inputs: [], outputs: [], redirected: false };
}

export function readShellLine(source: string): ShellLine {
  const shell = /[^\\/]*$/.exec(defaultShellBinary())![0].replace(/\.exe$/, "");
  const fish = shell === "fish";
  const statements: ShellStatement[] = [];
  let known: ShellLine["known"] = "all";
  let statementStart = 0;
  let commands: ShellCommand[] = [];
  let command = emptyCommand();
  let hasProgram = false;
  /** The word being read, or what follows the last list in it. */
  let word = null as ShellWord | null;
  /** Where that word starts in the line. */
  let wordStart = 0;
  /** What that word starts with, once for each item of the lists in it. */
  let starts: ShellWord[] = [];
  let listedText = 0;
  let wordQuoted = false;
  /** Braces in the word that are open, and neither plain nor a list. */
  let openBraces = 0;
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
    if (!word) {
      word = emptyWord();
      wordStart = i;
    }
    word.text += text;
    command.text += source.slice(i, i + length);
    i += length;
    return word;
  };
  const readWildcard = (length: number) => {
    const at = word?.text.length ?? 0;
    const expanding = read(length);
    if (expanding.expandsAt < 0) expanding.expandsAt = at;
  };
  const wholeWords = (rest: ShellWord) =>
    starts.length > 0 ? starts.map((start) => joinWords(start, rest)) : [rest];
  /** The word goes on with each item of the list. */
  const readItems = ({ items, end }: WordList) => {
    starts = wholeWords(read(end - i, "")).flatMap((start) =>
      items.map((text) =>
        joinWords(start, { ...emptyWord(), text, expandsAt: text.indexOf("*"), listed: true }),
      ),
    );
    word = emptyWord();
  };
  const endWord = () => {
    if (!word) return;
    // fish reads on to the closing brace, over blanks and operators.
    if (fish && openBraces > 0) unsure("none");
    let words = wholeWords(word);
    if (starts.length > 0) {
      for (const { text } of words) listedText += text.length;
      if (listedText > MAX_LISTED_TEXT) {
        unsure("commands");
        words = words.slice(0, 1);
      }
    }
    for (const whole of words) {
      if (!hasProgram && !wordQuoted && COMPOUND_WORDS.has(whole.text)) {
        unsure("none");
        continue;
      }
      if (!hasProgram) {
        const previous = command.words.at(-1);
        const option = `${previous?.text} ${whole.text}`;
        if (whole.text.startsWith("-") && !PREFIX_OPTIONS.test(option)) unsure("commands");
        hasProgram = !precedesProgram(whole, previous);
        // A shell splits the value of a variable, and the program may be part of it. It
        // does not split the value of an assignment.
        const expands = !hasProgram && (whole.variable || whole.expandsAt >= 0);
        if (expands && !/^[^=$]+=/.test(source.slice(wordStart, i))) unsure("commands");
      }
      command.words.push({ ...whole, end: command.text.length });
    }
    word = null;
    starts = [];
    wordQuoted = false;
    openBraces = 0;
  };
  const endCommand = (operator: string) => {
    endWord();
    if (command.words.length > 0) {
      commands.push({ ...command, text: command.text.trimEnd() });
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
      const fallback = /^\$\{\w+:?[-+](.*)\}$/.exec(variable)?.[1];
      read(variable.length, fallback).variable = true;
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
    const escaped = fish && /(?:^|[^\\])(?:\\\\)*\\$/.test(text);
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
    const written = word && !wordQuoted && starts.length === 0 ? word.text : "";
    // Some shells open `{name}>file` under a number of their own and set the variable to it.
    if (/^\{\w+\}$/.test(written)) unsure("none");
    const redirect = matchRedirect(source, i, written);
    if (redirect) {
      const { end, fdPrefixLength, input, output } = redirect;
      // Plain sh ends the command at the `&` of `&>`, and what follows the file is another.
      const bothOutputs = source[i] === "&" && !/^(?:ba|z|fi)sh$/.test(shell);
      if (bothOutputs && !endsCommand(source, end)) unsure("none");
      if (fdPrefixLength > 0) word = null;
      endWord();
      command.text = command.text.slice(0, command.text.length - fdPrefixLength);
      if (command.text) command.text += " ";
      command.redirected = true;
      if (input !== undefined) command.inputs.push(input);
      if (output !== undefined) command.outputs.push(output);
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
      if (command.text) command.text += ch;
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
        else if (fish && /[A-Za-z0-9]/.test(next)) unsure("commands");
        wordQuoted = true;
        read(2, next ?? "");
        break;
      case "#":
        // After an escaped character fish starts a comment inside a word, and a
        // comment after a continuation joins the next line to this one.
        if (fish && (afterContinuation || source[i - 2] === "\\")) unsure("none");
        if (word) read(1);
        else while (i < source.length && source[i] !== "\n") i++;
        break;
      case "*":
      case "?":
        readWildcard(1);
        break;
      case "[": {
        const characters = matchAt(CHARACTER_CLASS, source, i);
        if (characters) {
          readWildcard(characters.length);
          break;
        }
        // fish reads on to the `]`, over blanks and operators. `[` alone is a command.
        if (word || !/\s/.test(next ?? " ")) unsure("none");
        read(1);
        break;
      }
      case "{": {
        // Where a program is expected zsh opens a group with it, blank or not.
        if (!hasProgram) unsure(word ? "commands" : "none");
        const list = readList(source, i);
        const plain = matchAt(PLAIN_BRACES, source, i);
        if (list && list.items.length * Math.max(starts.length, 1) <= MAX_LISTED) {
          readItems(list);
        } else if (plain && !plain.includes("..")) {
          read(plain.length);
        } else {
          unsure("commands");
          openBraces++;
          read(1);
        }
        break;
      }
      case "}":
        // zsh closes a group with it, whatever stands before it.
        if (openBraces > 0) openBraces--;
        else unsure("commands");
        read(1);
        break;
      default:
        if (FOREIGN_BLANK.test(ch)) unsure("none");
        // Old fish redirects with `^` and `2^`, and zsh replaces `=name` with the path
        // of that program.
        else if (ch === "^" && fish && (!word || /^\d{1,10}$/.test(word.text))) unsure("commands");
        else if (ch === "=" && shell === "zsh" && !word && /[\w./-]/.test(next ?? ""))
          unsure("commands");
        read(1);
    }
  }
  endStatement("");
  if (!PLAIN_LINE.test(source.trim()) && !SHARED_SYNTAX_SHELL.test(shell)) unsure("none");
  return { statements, known };
}
