import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  bindEngineSession,
  createSession,
  loadSessionIndex,
  saveSessionIndex,
  touchSession,
} from "./transcripts";

const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let items: Map<string, string>;
let maxBytes: number;
const indexKey = "codeshell.sessionIndex.project.with.dots";
const projectId = "project.with.dots";
const oldId = "old.with.dots";

function usedBytes(): number {
  return [...items].reduce((sum, [key, value]) => sum + (key.length + value.length) * 2, 0);
}

function seedFullStorage(): void {
  saveSessionIndex(projectId, {
    activeSessionId: null,
    sessions: [
      { id: oldId, title: "Saved conversation", createdAt: 1, updatedAt: 1, pinned: true },
    ],
  });
  localStorage.setItem("codeshell.preferences", "keep preferences");
  maxBytes = usedBytes();
}

beforeEach(() => {
  items = new Map();
  maxBytes = Infinity;
  const storage: Storage = {
    get length() {
      return items.size;
    },
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      const previous = items.get(key);
      const before = previous === undefined ? 0 : (key.length + previous.length) * 2;
      if (usedBytes() - before + (key.length + value.length) * 2 > maxBytes)
        throw new DOMException("storage full", "QuotaExceededError");
      items.set(key, value);
    },
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
});

afterEach(() => {
  if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
  else delete (globalThis as Record<string, unknown>).localStorage;
});

test("keeps the new identity in memory while storage is full and persists it once storage recovers", () => {
  seedFullStorage();
  const created = createSession(projectId);
  touchSession(projectId, created.sessionId, "Retain this turn");
  bindEngineSession(projectId, created.sessionId, created.sessionId);
  const pending = loadSessionIndex(projectId);
  expect(pending.activeSessionId).toBe(created.sessionId);
  expect(pending.sessions).toContainEqual(
    expect.objectContaining({ id: created.sessionId, title: "Retain this turn" }),
  );
  expect(pending.sessions).toContainEqual(expect.objectContaining({ id: oldId, pinned: true }));
  expect(localStorage.getItem("codeshell.preferences")).toBe("keep preferences");
  maxBytes = Infinity;
  saveSessionIndex(projectId, pending);
  expect(JSON.parse(localStorage.getItem(indexKey)!)).toEqual(pending);
});

test("a successful index write from another window supersedes an unpersisted fallback", () => {
  seedFullStorage();
  const created = createSession(projectId);
  expect(loadSessionIndex(projectId).activeSessionId).toBe(created.sessionId);
  const otherWindow = { sessions: [], activeSessionId: null };
  items.set(indexKey, JSON.stringify(otherWindow));
  expect(loadSessionIndex(projectId)).toEqual(otherWindow);
});
