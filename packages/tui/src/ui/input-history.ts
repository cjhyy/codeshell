/**
 * Input history — JSONL-based persistent command history.
 *
 * Features:
 * - JSONL format for structured persistence (~/.code-shell/history.jsonl)
 * - Per-project grouping with current session priority
 * - Cross-session history with deduplication
 * - Ctrl+R search support via getTimestampedHistory()
 * - Append-only undo by submission ID on ESC interrupt
 *
 * Up/Down arrow navigation through past inputs is also supported.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ─── Configuration ─────────────────────────────────────────────────

const MAX_HISTORY_ITEMS = 500;
const CODE_SHELL_DIR = join(homedir(), ".code-shell");
const HISTORY_FILE = join(CODE_SHELL_DIR, "history.jsonl");

// Fallback: also read legacy plain-text history for migration
const LEGACY_HISTORY_FILE = join(CODE_SHELL_DIR, "history");

// ─── Types ─────────────────────────────────────────────────────────

interface HistoryLogEntry {
  /** Older JSONL entries and plain-text history have no ID. */
  id?: string;
  /** The display text / user input */
  display: string;
  /** Unix timestamp (ms) */
  timestamp: number;
  /** Project root directory */
  project: string;
  /** Session identifier */
  sessionId?: string;
}

export interface TimestampedHistoryEntry {
  display: string;
  timestamp: number;
}

// ─── State ─────────────────────────────────────────────────────────

let _sessionId = "";
let _projectRoot = "";
let _entries: HistoryLogEntry[] | null = null;
let _pendingEntries: HistoryLogEntry[] = [];
let _lastAddedId: string | undefined;
const _flushedEntries = new WeakSet<HistoryLogEntry>();
let _flushScheduled = false;
/** Stable in-memory order, even for identical inputs submitted in the same millisecond. */
const _entryOrder = new WeakMap<HistoryLogEntry, number>();
let _nextOrder = 0;
/** Bumped when an entry is removed, so live navigators drop stale snapshots. */
let _removalVersion = 0;

/**
 * Configure the history system with session and project context.
 * Call this once at startup.
 */
export function initHistory(sessionId: string, projectRoot: string): void {
  _sessionId = sessionId;
  _projectRoot = projectRoot;
}

// ─── Read ──────────────────────────────────────────────────────────

function ensureLoaded(): HistoryLogEntry[] {
  if (_entries !== null) return _entries;

  _entries = [];
  const undone = new Set<string>();

  // Load JSONL history
  if (existsSync(HISTORY_FILE)) {
    try {
      const content = readFileSync(HISTORY_FILE, "utf-8");
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (typeof entry?.display === "string" && entry.display) {
            if (isSensitiveHistoryInput(entry.display)) continue;
            _entries.push(entry);
          } else if (
            typeof entry?.undo === "string" &&
            entry.undo &&
            Object.keys(entry).length === 1
          ) {
            undone.add(entry.undo);
          }
        } catch {
          // Skip malformed lines
        }
      }
    } catch {
      // File read error — start fresh
    }
  }

  // Check before applying undo: an intentionally emptied history must stay empty.
  if (_entries.length === 0 && existsSync(LEGACY_HISTORY_FILE)) {
    try {
      const content = readFileSync(LEGACY_HISTORY_FILE, "utf-8");
      const lines = content.split("\n").filter((l) => l.trim().length > 0);
      for (const line of lines) {
        if (isSensitiveHistoryInput(line)) continue;
        _entries.push({
          display: line,
          timestamp: 0, // Unknown — legacy
          project: "",
          sessionId: "",
        });
      }
    } catch {
      // Ignore legacy read errors
    }
  }

  // Remove exact submissions before applying the window or deduplicating by text.
  if (undone.size) {
    _entries = _entries.filter((entry) => !entry.id || !undone.has(entry.id));
  }

  // Trim to max
  if (_entries.length > MAX_HISTORY_ITEMS) {
    _entries = _entries.slice(_entries.length - MAX_HISTORY_ITEMS);
  }

  for (const entry of _entries) _entryOrder.set(entry, _nextOrder++);
  return _entries;
}

/**
 * Get the history entries (most recent last). Current session
 * entries are prioritized: they sit after older sessions' entries, so the
 * navigator's Up (walking from the end) reaches them first.
 */
function getProjectHistory(): HistoryLogEntry[] {
  const entries = ensureLoaded();
  const currentSessionEntries: HistoryLogEntry[] = [];
  const otherEntries: HistoryLogEntry[] = [];
  const seen = new Set<string>();

  // Walk backwards (newest first) to deduplicate
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;

    // Filter by project if set
    if (_projectRoot && entry.project && entry.project !== _projectRoot) {
      continue;
    }

    if (seen.has(entry.display)) continue;
    seen.add(entry.display);

    if (entry.sessionId === _sessionId) {
      currentSessionEntries.push(entry);
    } else {
      otherEntries.push(entry);
    }

    if (seen.size >= MAX_HISTORY_ITEMS) break;
  }

  // Reverse to get chronological order (oldest first); current session last
  return [...otherEntries.reverse(), ...currentSessionEntries.reverse()];
}

// ─── Write ─────────────────────────────────────────────────────────

function appendRecords(records: (HistoryLogEntry | { undo: string })[]): boolean {
  try {
    mkdirSync(CODE_SHELL_DIR, { recursive: true });
    const jsonLines = records.map((e) => JSON.stringify(e)).join("\n") + "\n";
    appendFileSync(HISTORY_FILE, jsonLines, { encoding: "utf-8", mode: 0o600 });
    return true;
  } catch {
    // Best-effort — don't crash on write failure
    return false;
  }
}

function flushPendingEntries(): void {
  _flushScheduled = false;
  if (_pendingEntries.length === 0) return;
  if (appendRecords(_pendingEntries)) {
    for (const entry of _pendingEntries) _flushedEntries.add(entry);
  }
  _pendingEntries = [];
}

function scheduleFlush(): void {
  if (_flushScheduled) return;
  _flushScheduled = true;
  // Flush on next tick to batch rapid successive writes
  process.nextTick(flushPendingEntries);
}

/**
 * Return the submission ID only when the input was recorded.
 */
export function addToHistory(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed || isSensitiveHistoryInput(trimmed)) {
    _lastAddedId = undefined;
    return;
  }

  const entries = ensureLoaded();
  const id = randomUUID();
  const logEntry: HistoryLogEntry = {
    id,
    display: trimmed,
    timestamp: Date.now(),
    project: _projectRoot,
    sessionId: _sessionId,
  };

  // Add to in-memory list
  _entryOrder.set(logEntry, _nextOrder++);
  entries.push(logEntry);
  _lastAddedId = id;

  // Queue for disk write
  _pendingEntries.push(logEntry);
  scheduleFlush();
  return id;
}

function isSensitiveHistoryInput(input: string): boolean {
  // Settings may contain nested credentials even when the key looks harmless.
  // /force forwards its argument as a new submission.
  const words = input.trim().split(/\s+/);
  let at = 0;
  while (words[at]?.toLowerCase() === "/force") at++;
  const command = words[at]?.toLowerCase();
  return command === "/login"
    ? !!words[at + 1]
    : command === "/config" && words[at + 1]?.toLowerCase() === "set";
}

/** Undo the most recent addition once, without walking back through older inputs. */
export function removeLastFromHistory(): void {
  if (_lastAddedId) removeFromHistory(_lastAddedId);
}

/** ESC can target an older submission when later inputs are already queued. */
export function removeFromHistory(id: string): void {
  if (!id || !_entries) return;
  const index = _entries.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  const entry = _entries[index]!;
  if (id === _lastAddedId) _lastAddedId = undefined;

  const pending = _pendingEntries.indexOf(entry);
  if (pending !== -1) {
    _pendingEntries.splice(pending, 1);
  } else if (_flushedEntries.has(entry)) {
    appendRecords([{ undo: id }]);
  }
  _entries.splice(index, 1);
  _removalVersion++;
}

/**
 * Clear pending history entries (e.g. on session reset).
 */
export function clearPendingHistoryEntries(): void {
  _pendingEntries = [];
  _lastAddedId = undefined;
}

/**
 * Flush any pending writes synchronously (call at process exit).
 */
export function flushHistorySync(): void {
  flushPendingEntries();
}

// ─── Search (Ctrl+R support) ───────────────────────────────────────

/**
 * Get timestamped history entries for the current project.
 * Used for Ctrl+R search picker — deduped by display text, newest first.
 */
export function getTimestampedHistory(): TimestampedHistoryEntry[] {
  const entries = ensureLoaded();
  const seen = new Set<string>();
  const results: TimestampedHistoryEntry[] = [];

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (_projectRoot && entry.project && entry.project !== _projectRoot) continue;
    if (seen.has(entry.display)) continue;
    seen.add(entry.display);

    results.push({
      display: entry.display,
      timestamp: entry.timestamp,
    });

    if (results.length >= MAX_HISTORY_ITEMS) break;
  }

  return results;
}

/**
 * Search history entries matching a query string (case-insensitive).
 */
export function searchHistory(query: string): TimestampedHistoryEntry[] {
  if (!query.trim()) return getTimestampedHistory();
  const lower = query.toLowerCase();
  return getTimestampedHistory().filter((e) => e.display.toLowerCase().includes(lower));
}

// ─── Navigator (Up/Down arrow) ─────────────────────────────────────

/**
 * Create a history navigator for Up/Down arrow browsing.
 */
export function createHistoryNavigator() {
  let history = getProjectHistory();
  let current: HistoryLogEntry | undefined;
  let cursor = history.length; // Start past the end (current input)
  let savedCurrent = ""; // Stash the current input when navigating
  let removalVersion = _removalVersion;

  function syncAfterUndo(): void {
    if (removalVersion === _removalVersion) return;
    history = getProjectHistory();
    removalVersion = _removalVersion;
    cursor = history.length;
    if (!current) return;

    // Keep the selected submission, or its insertion point if it was undone.
    // Match the session grouping in getProjectHistory before comparing order.
    const inSession = current.sessionId === _sessionId;
    const order = _entryOrder.get(current)!;
    const index = history.findIndex((entry) => {
      const sameSession = entry.sessionId === _sessionId;
      return sameSession === inSession ? _entryOrder.get(entry)! >= order : sameSession;
    });
    if (index !== -1) cursor = index;
  }

  return {
    /** Move up (older). Returns the history entry or null if at top. */
    up(currentInput: string): string | null {
      syncAfterUndo();
      if (!current) savedCurrent = currentInput;
      if (cursor <= 0) return null;
      current = history[--cursor]!;
      return current.display;
    },

    /** Move down (newer). Returns the history entry, or the stashed input at bottom. */
    down(): string | null {
      syncAfterUndo();
      if (!current) return null;
      if (history[cursor] === current) cursor++;
      current = history[cursor];
      return current?.display ?? savedCurrent;
    },

    /** Reset cursor to bottom (call on submit). */
    reset(): void {
      current = undefined;
      cursor = history.length;
      savedCurrent = "";
    },

    /** Refresh after addToHistory mutates the array. */
    refresh(): void {
      history = getProjectHistory();
      removalVersion = _removalVersion;
      current = undefined;
      cursor = history.length;
      savedCurrent = "";
    },
  };
}
