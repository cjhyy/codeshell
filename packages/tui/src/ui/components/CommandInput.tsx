/**
 * CommandInput — text input with slash command autocomplete.
 *
 * When the user types "/" at the start, a filterable command list appears.
 * Arrow keys navigate, Tab/Enter selects, Esc dismisses.
 */
import { useState, useMemo, useEffect, useRef } from "react";
import { Box, Text, useInput } from "../../render/index.js";
import { createVimState } from "../vim-mode.js";
import TextInput from "./TextInput.js";
import { createHistoryNavigator, addToHistory } from "../input-history.js";

interface CommandDef {
  name: string;
  description: string;
  /** Optional usage string like "/fullscreen [on|off|toggle]" — the
   *  bracketed portion is rendered dim after the command name once the
   *  user has finished typing it. */
  usage?: string;
}

/** Extract the args portion of a usage string for inline hinting.
 *  "/fullscreen [on|off|toggle]" → "[on|off|toggle]"
 *  "/sid"                        → ""                                  */
function extractUsageHint(name: string, usage: string | undefined): string {
  if (!usage) return "";
  const trimmed = usage.trim();
  if (!trimmed.startsWith(name)) return "";
  return trimmed.slice(name.length).trim();
}

interface CommandInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string, historyId?: string) => void;
  commands: CommandDef[];
  placeholder?: string;
  /** Fired when ↓ is pressed and input is empty and history is exhausted.
   *  Used by App.tsx to move keyboard focus into the AgentDock.  */
  onArrowOut?: (direction: "down") => void;
  /** When true, skip ALL key handling. Used while another part of the UI
   *  (e.g. the AgentDock) owns the keyboard. The text input still renders;
   *  only the useInput body short-circuits. */
  disabled?: boolean;
  dictationRevision?: number;
  vimEnabled?: boolean;
  running?: boolean;
}

const MAX_VISIBLE = 8;

export function CommandInput({
  value,
  onChange,
  onSubmit,
  commands,
  placeholder,
  onArrowOut,
  disabled,
  dictationRevision = 0,
  vimEnabled = false,
  running = false,
}: CommandInputProps) {
  const [vim, setVim] = useState(createVimState);
  const inserting = !vimEnabled || vim.mode === "insert";
  const [selectedIndex, setSelectedIndex] = useState(0);
  const historyRef = useRef(createHistoryNavigator());
  // Track whether the current value came from history navigation —
  // if so, suppress the autocomplete menu so ↑↓ keep browsing history.
  const [fromHistory, setFromHistory] = useState(false);
  // Bumped whenever we rewrite the input from outside (tab completion,
  // history navigation, Enter-completion) so TextInput's internal cursor
  // snaps to the end of the new value instead of staying at its old
  // offset and landing in the middle.
  const [cursorResetCounter, setCursorResetCounter] = useState(0);

  // Show autocomplete when input starts with "/" and no space yet (still typing cmd name),
  // but NOT when the value was filled by history navigation.
  const showAutocomplete =
    inserting && !fromHistory && value.startsWith("/") && !value.includes(" ");
  const filter = value.slice(1).toLowerCase();

  const filtered = useMemo(() => {
    if (!showAutocomplete) return [];
    if (filter === "") return commands;
    return commands.filter(
      (c) =>
        c.name.slice(1).toLowerCase().includes(filter) ||
        c.description.toLowerCase().includes(filter),
    );
  }, [showAutocomplete, filter, commands]);

  // Sync selectedIndex when filtered list shrinks
  useEffect(() => {
    if (filtered.length > 0 && selectedIndex >= filtered.length) {
      setSelectedIndex(filtered.length - 1);
    } else if (filtered.length === 0 && selectedIndex !== 0) {
      setSelectedIndex(0);
    }
  }, [filtered.length, selectedIndex]);

  useInput((ch, key) => {
    if (disabled || !inserting || (key.escape && vimEnabled)) return;
    // Autocomplete navigation takes priority
    if (showAutocomplete && filtered.length > 0) {
      if (key.upArrow) {
        setSelectedIndex(Math.max(0, selectedIndex - 1));
        return;
      } else if (key.downArrow) {
        setSelectedIndex(Math.min(filtered.length - 1, selectedIndex + 1));
        return;
      } else if (key.tab) {
        const cmd = filtered[selectedIndex];
        if (cmd) {
          onChange(cmd.name + " ");
          setCursorResetCounter((n) => n + 1);
          setSelectedIndex(0);
        }
        return;
      } else if (key.escape) {
        onChange("");
        setSelectedIndex(0);
        return;
      }
    }

    // P1.7: Input history navigation (when autocomplete is not active)
    if (key.upArrow) {
      const prev = historyRef.current.up(value);
      if (prev !== null) {
        setFromHistory(true);
        onChange(prev);
        setCursorResetCounter((n) => n + 1);
      }
    } else if (key.downArrow) {
      const next = historyRef.current.down();
      if (next !== null) {
        setFromHistory(true);
        onChange(next);
        setCursorResetCounter((n) => n + 1);
        return;
      }
      // History exhausted AND input is empty → let parent handle (dock focus).
      if (value.length === 0) {
        onArrowOut?.("down");
      }
    }
  });

  const handleChange = (v: string) => {
    // User typed/deleted — reset history navigation position so next
    // ↑ starts from the most recent entry instead of continuing from
    // the old cursor position.
    historyRef.current.reset();
    setFromHistory(false);
    onChange(v);
    setSelectedIndex(0);
  };

  const handleSubmit = (v: string) => {
    // If autocomplete is showing and user presses Enter, complete first
    if (showAutocomplete && filtered.length > 0 && filter.length > 0) {
      const cmd = filtered[selectedIndex];
      if (cmd && v.trim() === value.trim()) {
        // If the typed value exactly matches a command, submit it
        const exactMatch = filtered.find((c) => c.name === v.trim());
        if (exactMatch) {
          onSubmit(v);
          setSelectedIndex(0);
          historyRef.current.reset();
          return;
        }
        // Otherwise autocomplete
        onChange(cmd.name + " ");
        setCursorResetCounter((n) => n + 1);
        setSelectedIndex(0);
        return;
      }
    }
    // P1.7: Record input history and reset navigator
    const historyId = addToHistory(v);
    historyRef.current.refresh();
    setFromHistory(false);
    onSubmit(v, historyId);
    setSelectedIndex(0);
  };

  // Compute visible window for scrolling
  const start = Math.max(0, selectedIndex - MAX_VISIBLE + 1);
  const visible = filtered.slice(start, start + MAX_VISIBLE);
  const visibleStartIndex = start;

  // Inline arg hint: only when the input is exactly "/<cmd> " (user just
  // finished a tab-completion or typed the trailing space themselves) AND
  // the matching command has a documented arg list. Once the user starts
  // typing args the hint goes away — it would visually collide with
  // their input.
  const inlineHint = (() => {
    if (!value.startsWith("/") || !value.endsWith(" ")) return undefined;
    const head = value.trimEnd();
    // Exactly one space after the command (no args typed yet).
    if (value.length !== head.length + 1) return undefined;
    const cmd = commands.find((c) => c.name === head);
    if (!cmd) return undefined;
    const hint = extractUsageHint(cmd.name, cmd.usage);
    return hint || undefined;
  })();

  return (
    <Box flexDirection="column">
      {/* Autocomplete dropdown (above input) */}
      {showAutocomplete && filtered.length > 0 && (
        <Box flexDirection="column" marginLeft={2} marginBottom={0}>
          {start > 0 && <Text dim> ↑ {start} more</Text>}
          {visible.map((cmd, i) => {
            const globalIdx = visibleStartIndex + i;
            const isSelected = globalIdx === selectedIndex;
            return (
              <Box key={cmd.name}>
                <Text color={isSelected ? "cyanBright" : undefined} bold={isSelected}>
                  {isSelected ? "▸ " : "  "}
                </Text>
                <Text color={isSelected ? "cyanBright" : "white"} bold={isSelected}>
                  {cmd.name}
                </Text>
                <Text dim> {cmd.description}</Text>
              </Box>
            );
          })}
          {start + MAX_VISIBLE < filtered.length && (
            <Text dim> ↓ {filtered.length - start - MAX_VISIBLE} more</Text>
          )}
        </Box>
      )}

      {/* Input line */}
      <Box flexDirection="column">
        <Box>
          {vimEnabled && (
            <Text dim>
              {vim.mode === "command"
                ? ":" + vim.commandBuffer + " "
                : vim.mode.toUpperCase() + " "}
            </Text>
          )}
          <Text>{"❯ "}</Text>
          <TextInput
            vim={vimEnabled ? vim : undefined}
            onVim={setVim}
            running={running}
            value={value}
            onChange={handleChange}
            onSubmit={handleSubmit}
            placeholder={placeholder ?? "Ask anything… (/ for commands, ↑ for history)"}
            focus={!disabled}
            hint={inlineHint}
            cursorResetCounter={cursorResetCounter + dictationRevision}
          />
        </Box>
      </Box>
    </Box>
  );
}
