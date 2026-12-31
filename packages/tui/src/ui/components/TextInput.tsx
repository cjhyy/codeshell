/**
 * TextInput — enhanced text input with multiline, word navigation, and paste support.
 *
 * Features beyond basic input:
 * - Multiline editing (newlines via paste or Shift+Enter proxy)
 * - Word-level navigation: Ctrl+W (delete word back), Alt+B/F (word jump)
 * - Emacs bindings: Ctrl+A/E (home/end), Ctrl+K (kill to end), Ctrl+U (kill to start)
 * - ANSI inverse-video cursor
 */
import { terminalText } from "../../utils/terminal-text.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Ansi, Box, Text, useInput } from "../../render/index.js";

import {
  createVimState,
  nextCharacter,
  previousCharacter,
  processVimKey,
  type VimState,
} from "../vim-mode.js";

interface TextInputProps {
  vim?: VimState;
  onVim?: (state: VimState) => void;
  running?: boolean;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  placeholder?: string;
  focus?: boolean;
  /** Suffix rendered dim after the cursor — e.g. "on|off" arg hint for
   *  a slash command. Not part of `value`; not editable. */
  hint?: string;
  /** Render the current value as bullets while preserving the editable value. */
  mask?: boolean;
  /** Bumping this number snaps the cursor to value.length on the next
   *  render. Use when the parent rewrites `value` externally (e.g. tab
   *  completion) — the in-component cursor would otherwise stay at its
   *  pre-rewrite offset and land in the middle of the new text. */
  cursorResetCounter?: number;
}

const INV_ON = "\x1b[7m";
const INV_OFF = "\x1b[27m";
const DIM_ON = "\x1b[2m";
const DIM_OFF = "\x1b[22m";

// Word boundary: jump over non-word chars, then word chars (emacs-style)
function wordBoundaryLeft(text: string, pos: number): number {
  let i = pos;
  // Skip non-word chars
  while (i > 0 && !/\w/.test(text[i - 1]!)) i--;
  // Skip word chars
  while (i > 0 && /\w/.test(text[i - 1]!)) i--;
  return i;
}

function wordBoundaryRight(text: string, pos: number): number {
  let i = pos;
  // Skip word chars
  while (i < text.length && /\w/.test(text[i]!)) i++;
  // Skip non-word chars
  while (i < text.length && !/\w/.test(text[i]!)) i++;
  return i;
}

export default function TextInput({
  value,
  onChange: publish,
  onSubmit,
  placeholder,
  focus = true,
  hint,
  mask = false,
  cursorResetCounter,
  vim,
  onVim,
  running,
}: TextInputProps) {
  // Cursor is owned by this component. We previously had a `useEffect` that
  // snapped cursorOffset back to `value.length` whenever `value` changed —
  // it broke mid-string typing (cursor jumped to end after each char) and
  // post-paste display (cursor "disappeared" because the effect raced the
  // keypress handler and clamped past the just-inserted text). All cursor
  // movement now flows through the keyboard branches below; if it drifts
  // out of bounds we clamp at render time.
  const [rawCursor, renderCursor] = useState(value.length);
  const cursorOffset = Math.min(Math.max(0, rawCursor), value.length);

  // The terminal may deliver multiple edits and Enter before the next render.
  const latest = useRef({ value, cursorOffset });
  useLayoutEffect(() => {
    latest.current = { value, cursorOffset };
  });
  function setCursorOffset(next: number) {
    latest.current.cursorOffset = next;
    renderCursor(next);
  }
  function onChange(next: string) {
    latest.current.value = next;
    publish(next);
  }

  // Parent can request "snap to end" by bumping cursorResetCounter — used
  // by tab-completion where the value is rewritten from outside the input
  // and the cursor would otherwise stay at its pre-completion offset.
  useEffect(() => {
    if (cursorResetCounter === undefined) return;
    setCursorOffset(value.length);
    // value is intentionally NOT in deps — we only want to react to the
    // explicit signal, not to every value change (which is the bug the
    // commented-out useEffect above warns about).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursorResetCounter]);

  const isMultiline = value.includes("\n");
  const lineCount = isMultiline ? value.split("\n").length : 0;
  const displayValue = mask ? value.replace(/[^\n]/g, "•") : value;

  useInput((input, key) => {
    if (!focus) return;
    const { value, cursorOffset } = latest.current;
    if (key.return && (key.shift || key.meta)) {
      onChange(value.slice(0, cursorOffset) + "\n" + value.slice(cursorOffset));
      setCursorOffset(cursorOffset + 1);
      return;
    }
    if (vim && onVim && !key.ctrl && (!key.meta || key.escape) && !(key.escape && running)) {
      if (key.return && vim.mode === "normal") {
        onVim({ ...createVimState(), register: vim.register, lineRegister: vim.lineRegister });
        onSubmit?.(value);
        return;
      }
      const name = key.escape
        ? "escape"
        : key.return
          ? "return"
          : key.backspace
            ? "backspace"
            : input;
      const char = key.leftArrow
        ? "h"
        : key.rightArrow
          ? "l"
          : key.upArrow
            ? "k"
            : key.downArrow
              ? "j"
              : input;
      const result = processVimKey(name, char, value, { ...vim, cursor: cursorOffset });
      if (result.consumed) {
        onVim(
          result.action === "submit"
            ? { ...createVimState(), register: vim.register, lineRegister: vim.lineRegister }
            : result.state,
        );
        if (result.text !== value) onChange(result.text);
        setCursorOffset(result.state.cursor);
        if (result.action === "submit") onSubmit?.(result.text);
        return;
      }
    }

    if (key.return) {
      if (vim && onVim)
        onVim({ ...createVimState(), register: vim.register, lineRegister: vim.lineRegister });
      onSubmit?.(value);
      return;
    }

    if (key.backspace) {
      if (cursorOffset > 0) {
        const previous = vim ? previousCharacter(value, cursorOffset) : cursorOffset - 1;
        const before = value.slice(0, previous);
        const after = value.slice(cursorOffset);
        onChange(before + after);
        setCursorOffset(previous);
      }
      return;
    }

    if (key.delete) {
      if (cursorOffset < value.length) {
        const before = value.slice(0, cursorOffset);
        const after = value.slice(cursorOffset + 1);
        onChange(before + after);
      }
      return;
    }

    if (key.leftArrow) {
      if (key.meta || key.ctrl) {
        // Alt+Left / Ctrl+Left: word jump
        setCursorOffset(wordBoundaryLeft(value, cursorOffset));
      } else {
        setCursorOffset(
          vim ? previousCharacter(value, cursorOffset) : Math.max(0, cursorOffset - 1),
        );
      }
      return;
    }

    if (key.rightArrow) {
      if (key.meta || key.ctrl) {
        // Alt+Right / Ctrl+Right: word jump
        setCursorOffset(wordBoundaryRight(value, cursorOffset));
      } else {
        setCursorOffset(
          vim ? nextCharacter(value, cursorOffset) : Math.min(value.length, cursorOffset + 1),
        );
      }
      return;
    }

    // Emacs: Ctrl+A — beginning of line
    if (key.ctrl && input === "a") {
      setCursorOffset(0);
      return;
    }

    // Emacs: Ctrl+E — end of line
    if (key.ctrl && input === "e") {
      setCursorOffset(value.length);
      return;
    }

    // Emacs: Ctrl+K — kill to end of line
    if (key.ctrl && input === "k") {
      onChange(value.slice(0, cursorOffset));
      return;
    }

    // Emacs: Ctrl+U — kill to start of line
    if (key.ctrl && input === "u") {
      onChange(value.slice(cursorOffset));
      setCursorOffset(0);
      return;
    }

    // Ctrl+W — delete word backward
    if (key.ctrl && input === "w") {
      const newPos = wordBoundaryLeft(value, cursorOffset);
      const before = value.slice(0, newPos);
      const after = value.slice(cursorOffset);
      onChange(before + after);
      setCursorOffset(newPos);
      return;
    }

    // Alt+B — word backward
    if (key.meta && input === "b") {
      setCursorOffset(wordBoundaryLeft(value, cursorOffset));
      return;
    }

    // Alt+F — word forward
    if (key.meta && input === "f") {
      setCursorOffset(wordBoundaryRight(value, cursorOffset));
      return;
    }

    // Alt+D — delete word forward
    if (key.meta && input === "d") {
      const newPos = wordBoundaryRight(value, cursorOffset);
      const before = value.slice(0, cursorOffset);
      const after = value.slice(newPos);
      onChange(before + after);
      return;
    }

    // Regular character input (including pasted multi-char strings with newlines).
    // Strip control bytes that aren't `\n` or `\t` so a pasted terminal diff
    // (which carries raw `\x1b[…m` color codes) can't break the inverse-video
    // cursor renderer below — without this, the cursor visually disappears
    // after a paste because the embedded ESC closes our INV_ON sequence.
    //
    // Also normalize CR / CRLF → LF before the control-byte sweep: macOS
    // pastes (and most cross-platform clipboards) carry `\r` line separators,
    // which the regex would otherwise scrub entirely — collapsing a multi-line
    // paste into one long line that overflows the prompt and "loses" the
    // cursor visually as the inline render scrolls off-screen.
    if (input && !key.ctrl && !key.meta) {
      const normalized = input.replace(/\r\n?/g, "\n");
      // eslint-disable-next-line no-control-regex
      const cleaned = normalized.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
      if (!cleaned) return;
      const before = value.slice(0, cursorOffset);
      const after = value.slice(cursorOffset);
      onChange(before + cleaned + after);
      setCursorOffset(cursorOffset + cleaned.length);
    }
  });

  // ─── Render ────────────────────────────────────────────────────

  if (!value && placeholder) {
    if (focus) {
      return (
        <Ansi>{INV_ON + " " + INV_OFF + DIM_ON + " " + terminalText(placeholder) + DIM_OFF}</Ansi>
      );
    }
    return <Ansi>{DIM_ON + terminalText(placeholder) + DIM_OFF}</Ansi>;
  }

  // Highlight the whole selected range across lines, including complete graphemes.
  const lo = vim?.mode === "visual" ? Math.min(vim.visualStart, cursorOffset) : cursorOffset;
  const end = vim?.mode === "visual" ? Math.max(vim.visualStart, cursorOffset) : cursorOffset;
  const highlightEnd = vim
    ? nextCharacter(displayValue, end)
    : Math.min(displayValue.length, end + 1);
  function paintLine(line: string, start: number): string {
    if (!focus) return terminalText(line);
    if (end < start || lo > start + line.length) return terminalText(line);
    const from = Math.max(0, lo - start);
    const to = Math.min(line.length, highlightEnd - start);
    // Cursor coordinates refer to the editable value, not its escaped display.
    return (
      terminalText(line.slice(0, from)) +
      INV_ON +
      (terminalText(line.slice(from, to)) || " ") +
      INV_OFF +
      terminalText(line.slice(to))
    );
  }

  // Multiline rendering — show each line with cursor
  if (isMultiline) {
    const lines = displayValue.split("\n");
    let charsSoFar = 0;

    return (
      <Box flexDirection="column">
        {lines.map((line, lineIdx) => {
          const lineStart = charsSoFar;
          const lineEnd = lineStart + line.length;
          charsSoFar = lineEnd + 1; // +1 for the \n

          const prefix = lineIdx === 0 ? "" : "  ";
          return (
            <Box key={lineIdx}>
              <Text dim>{prefix}</Text>
              <Ansi>{paintLine(line, lineStart)}</Ansi>
            </Box>
          );
        })}
        <Text dim>{`  (${lineCount} lines)`}</Text>
      </Box>
    );
  }

  // Single-line rendering
  // Show hint only when cursor is at the end and there's no text after it.
  // Mid-edit hints would visually collide with the rest of the input.
  const showHint = focus && hint && cursorOffset === value.length;

  if (focus) {
    return (
      <Ansi>
        {paintLine(displayValue, 0) + (showHint ? DIM_ON + terminalText(hint) + DIM_OFF : "")}
      </Ansi>
    );
  }
  return <Ansi>{terminalText(displayValue)}</Ansi>;
}
