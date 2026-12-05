/**
 * Vim mode — vim keybinding layer for the text input.
 *
 * Supports Normal, Insert, and Visual modes with basic vim motions.
 */

import { getGraphemeSegmenter, getWordSegmenter } from "@cjhyy/code-shell-core/internal";

export type VimMode = "normal" | "insert" | "visual" | "command";

export interface VimState {
  mode: VimMode;
  cursor: number;
  commandBuffer: string;
  visualStart: number;
  register: string;
  pendingDelete?: boolean;
  lineRegister?: boolean;
  undo?: { text: string; cursor: number };
}

export function createVimState(): VimState {
  return {
    mode: "insert", // Start in insert mode (like default editor)
    cursor: 0,
    commandBuffer: "",
    visualStart: 0,
    register: "",
  };
}

export interface VimResult {
  state: VimState;
  text: string;
  consumed: boolean;
  action?: "submit";
}

/**
 * Process a key press in vim mode.
 */
export function processVimKey(key: string, char: string, text: string, state: VimState): VimResult {
  const s = { ...state };
  if (s.mode !== "insert" && s.cursor >= text.length)
    s.cursor = previousCharacter(text, text.length);
  if (key === "escape" || char !== "d") s.pendingDelete = false;

  // ESC always goes to normal mode
  if (key === "escape") {
    if (s.mode === "insert")
      s.cursor = Math.max(lineStart(text, s.cursor), previousCharacter(text, s.cursor));
    s.mode = "normal";
    s.commandBuffer = "";
    return { state: s, text, consumed: true };
  }

  if (s.mode === "insert") {
    // In insert mode, pass through to TextInput (not consumed)
    return { state: s, text, consumed: false };
  }

  if (s.mode === "command") {
    return handleCommandMode(char, key, text, s);
  }

  const moved = moveCursor(char, text, s.cursor);
  if (moved !== null) return { state: { ...s, cursor: moved }, text, consumed: true };
  if (s.mode === "normal") {
    const result = handleNormalMode(char, text, s);
    if (result.text !== text && char !== "u") result.state.undo = { text, cursor: state.cursor };
    return result;
  }

  if (s.mode === "visual") {
    const result = handleVisualMode(char, text, s);
    if (result.text !== text) result.state.undo = { text, cursor: state.cursor };
    return result;
  }

  return { state: s, text, consumed: false };
}

function handleNormalMode(char: string, text: string, s: VimState): VimResult {
  switch (char) {
    // Mode changes
    case "i":
      s.mode = "insert";
      return { state: s, text, consumed: true };
    case "a":
      s.mode = "insert";
      s.cursor = nextCharacter(text, s.cursor);
      return { state: s, text, consumed: true };
    case "A":
      s.mode = "insert";
      s.cursor = lineEnd(text, s.cursor);
      return { state: s, text, consumed: true };
    case "I":
      s.mode = "insert";
      s.cursor = lineStart(text, s.cursor);
      return { state: s, text, consumed: true };
    case "o":
      s.mode = "insert";
      const end = lineEnd(text, s.cursor);
      s.cursor = end + 1;
      return { state: s, text: text.slice(0, end) + "\n" + text.slice(end), consumed: true };
    case "v":
      s.mode = "visual";
      s.visualStart = s.cursor;
      return { state: s, text, consumed: true };
    case ":":
      s.mode = "command";
      s.commandBuffer = "";
      return { state: s, text, consumed: true };

    // Editing
    case "x":
      if (s.cursor < text.length) {
        s.lineRegister = false;
        s.register = text.slice(s.cursor, nextCharacter(text, s.cursor));
        text = text.slice(0, s.cursor) + text.slice(nextCharacter(text, s.cursor));
        // Deleting the last char can leave the cursor one past the new end;
        // re-clamp into [0, length-1] (0 when empty).
        s.cursor = Math.min(s.cursor, previousCharacter(text, text.length));
      }
      return { state: s, text, consumed: true };
    case "d": {
      if (!s.pendingDelete) {
        s.pendingDelete = true;
        return { state: s, text, consumed: true };
      }
      s.pendingDelete = false;
      const start = lineStart(text, s.cursor);
      const newline = text.indexOf("\n", s.cursor);
      const end = newline < 0 ? text.length : newline + 1;
      s.lineRegister = true;
      s.register = text.slice(start, newline < 0 ? text.length : newline);
      const cut = newline < 0 && start > 0 ? start - 1 : start;
      text = text.slice(0, cut) + text.slice(end);
      s.cursor = Math.min(cut, previousCharacter(text, text.length));
      return { state: s, text, consumed: true };
    }
    case "p": {
      if (s.lineRegister) {
        if (!text) return { state: { ...s, cursor: 0 }, text: s.register, consumed: true };
        const end = lineEnd(text, s.cursor);
        const addition = "\n" + s.register;
        text = text.slice(0, end) + addition + text.slice(end);
        s.cursor = end + 1;
        return { state: s, text, consumed: true };
      }
      if (!s.register) return { state: s, text, consumed: true };
      const at = nextCharacter(text, s.cursor);
      text = text.slice(0, at) + s.register + text.slice(at);
      s.cursor = previousCharacter(text, at + s.register.length);
      return { state: s, text, consumed: true };
    }
    case "u":
      if (s.undo) {
        text = s.undo.text;
        s.cursor = s.undo.cursor;
        s.undo = undefined;
      }
      return { state: s, text, consumed: true };

    default:
      return { state: s, text, consumed: true };
  }
}

function handleVisualMode(char: string, text: string, s: VimState): VimResult {
  switch (char) {
    case "d":
    case "x": {
      const start = Math.min(s.visualStart, s.cursor);
      const end = nextCharacter(text, Math.max(s.visualStart, s.cursor));
      s.lineRegister = false;
      s.register = text.slice(start, end);
      text = text.slice(0, start) + text.slice(end);
      s.cursor = start;
      s.mode = "normal";
      return { state: s, text, consumed: true };
    }
    case "y": {
      const start = Math.min(s.visualStart, s.cursor);
      const end = nextCharacter(text, Math.max(s.visualStart, s.cursor));
      s.lineRegister = false;
      s.register = text.slice(start, end);
      s.mode = "normal";
      return { state: s, text, consumed: true };
    }
    default:
      s.mode = "normal";
      return { state: s, text, consumed: true };
  }
}

function handleCommandMode(char: string, key: string, text: string, s: VimState): VimResult {
  if (key === "return") {
    const cmd = s.commandBuffer.trim();
    s.mode = "normal";
    s.commandBuffer = "";
    // Colon commands belong to the draft editor. Only an explicit :send submits.
    if (cmd === "q" || cmd === "wq") s.mode = "insert";
    return {
      state: s,
      text,
      consumed: true,
      ...(cmd === "send" ? { action: "submit" as const } : {}),
    };
  }
  if (key === "backspace") {
    s.commandBuffer = s.commandBuffer.slice(0, -1);
    return { state: s, text, consumed: true };
  }
  s.commandBuffer += char;
  return { state: s, text, consumed: true };
}

export function nextCharacter(text: string, at: number): number {
  if (at >= text.length) return text.length;
  const part = getGraphemeSegmenter().segment(text).containing(Math.max(0, at));
  return part ? part.index + part.segment.length : text.length;
}
export function previousCharacter(text: string, at: number): number {
  return at > 0
    ? (getGraphemeSegmenter()
        .segment(text)
        .containing(Math.min(text.length, at) - 1)?.index ?? 0)
    : 0;
}

// ─── Word motion helpers ────────────────────────────────────────

function lineStart(text: string, at: number): number {
  return at > 0 ? text.lastIndexOf("\n", at - 1) + 1 : 0;
}
function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}
function moveCursor(char: string, text: string, at: number): number | null {
  switch (char) {
    case "h":
      return Math.max(lineStart(text, at), previousCharacter(text, at));
    case "l":
      return Math.min(
        Math.max(lineStart(text, at), previousCharacter(text, lineEnd(text, at))),
        nextCharacter(text, at),
      );
    case "0":
      return lineStart(text, at);
    case "$":
      return Math.max(lineStart(text, at), previousCharacter(text, lineEnd(text, at)));
    case "w":
      return nextWordStart(text, at);
    case "b":
      return prevWordStart(text, at);
    case "e":
      return nextWordEnd(text, at);
    case "j":
    case "k": {
      const start = lineStart(text, at);
      const end = lineEnd(text, at);
      if ((char === "j" && end === text.length) || (char === "k" && start === 0)) return at;
      const target = char === "j" ? end + 1 : lineStart(text, start - 1);
      const nextEnd = lineEnd(text, target);
      if (target === nextEnd) return target;
      const column = [...getGraphemeSegmenter().segment(text.slice(start, at))].length;
      const cells = [...getGraphemeSegmenter().segment(text.slice(target, nextEnd))];
      return target + cells[Math.min(column, cells.length - 1)]!.index;
    }
    default:
      return null;
  }
}
function nextWordStart(text: string, pos: number): number {
  for (const part of getWordSegmenter().segment(text))
    if (part.index > pos && part.segment.trim()) return part.index;
  return previousCharacter(text, text.length);
}
function prevWordStart(text: string, pos: number): number {
  let result = 0;
  for (const part of getWordSegmenter().segment(text)) {
    if (part.index >= pos) break;
    if (part.segment.trim()) result = part.index;
  }
  return result;
}
function nextWordEnd(text: string, pos: number): number {
  const segments = getGraphemeSegmenter().segment(text);
  for (const part of getWordSegmenter().segment(text)) {
    const last = part.index + part.segment.length - 1;
    if (last > pos && part.segment.trim()) {
      const end = segments.containing(last)?.index ?? last;
      if (end > pos) return end;
    }
  }
  return previousCharacter(text, text.length);
}
