/**
 * Built-in memory tools — let the LLM list / read / save / delete persistent
 * memory entries via schema-validated tool calls (no JSON-in-text parsing).
 *
 * Two scopes are exposed:
 *   - "user"   Entries the user owns. Save / Delete here is permission-gated
 *              (permissionDefault: "ask" set in the registry) so the user
 *              confirms each modification. Reading is always free.
 *   - "dream"  The auto-consolidation workspace. Save / Delete go through
 *              with no prompt — this is the LLM's scratch area for the
 *              auto-dream pipeline (and also reachable in normal sessions
 *              when the user asks to clean it up).
 *
 * Delete is SOFT — files are moved to <baseDir>/memory-trash/<ISO>/<scope>/
 * by MemoryManager, so accidental deletions are recoverable by hand.
 *
 * Three locations are exposed:
 *   - "global"   Cross-project memory under CODE_SHELL_HOME.
 *   - "project"  Memory scoped to ctx.cwd (the backward-compatible default).
 *   - "profile"  Portable memory owned by the active digital-human profile;
 *                available only when ToolContext.profileMemoryDir is present.
 */

import type { ToolDefinition } from "../../types.js";
import type { ToolContext } from "../context.js";
import { redactSecrets } from "../../logging/sanitize-messages.js";
import {
  MemoryManager,
  type MemoryEntry,
  type MemoryOrigin,
  type MemoryScope,
} from "../../session/memory.js";

const VALID_SCOPES: readonly MemoryScope[] = ["user", "dream"] as const;
const VALID_TYPES = ["user", "feedback", "project", "reference"] as const;
const VALID_ORIGINS: readonly MemoryOrigin[] = ["auto", "manual", "dream"] as const;

type MemoryLocation = "global" | "project" | "profile";

function parseScope(raw: unknown): MemoryScope | string {
  if (typeof raw !== "string") return 'Error: scope is required ("user" or "dream")';
  if (!VALID_SCOPES.includes(raw as MemoryScope)) {
    return `Error: scope must be "user" or "dream", got "${raw}"`;
  }
  return raw as MemoryScope;
}

/** Location defaults to project for backward compatibility. */
function parseLocation(raw: unknown): MemoryLocation {
  if (raw === "global" || raw === "profile") return raw;
  return "project";
}

function parseOrigin(raw: unknown): MemoryOrigin | undefined {
  return typeof raw === "string" && VALID_ORIGINS.includes(raw as MemoryOrigin)
    ? (raw as MemoryOrigin)
    : undefined;
}

function mmFor(
  ctx: ToolContext | undefined,
  scope: MemoryScope,
  location: MemoryLocation = "project",
): MemoryManager {
  const beforeWrite = ctx?.signal ? () => ctx.signal!.throwIfAborted() : undefined;
  if (location === "profile") {
    if (!ctx?.profileMemoryDir) {
      throw new Error(
        'profile memory is unavailable for this run; activate a digital human with portableMemory enabled before using location "profile"',
      );
    }
    return new MemoryManager({ baseDir: ctx.profileMemoryDir, scope, beforeWrite });
  }
  // location=global → omit projectDir so the manager points at the global store.
  return new MemoryManager({
    beforeWrite,
    baseDir: ctx?.memoryBaseDir,
    projectDir: location === "global" ? undefined : ctx?.cwd,
    scope,
  });
}

const LOCATION_SCHEMA = {
  type: "string",
  enum: ["global", "project", "profile"],
  description:
    'Which store: "global" (applies across all projects), "project" (this repo only), or "profile" (travels with the active digital human; requires portableMemory). Defaults to "project".',
} as const;

// ─── MemoryList ────────────────────────────────────────────────────────────

export const memoryListToolDef: ToolDefinition = {
  name: "MemoryList",
  description:
    "List persistent memory entries from one scope. " +
    "Returns each entry's exact scope/location locator, id, origin, counts, name, type, and short description (not the full content — use MemoryRead for that). " +
    "Use this before MemorySave/MemoryDelete to find the exact name to target. " +
    "Copy the returned scope and location exactly when calling MemoryRead; never guess them from the entry name or type. " +
    'Scopes: "user" (entries the user owns; you need permission to modify) or "dream" (auto-consolidation workspace; you may freely modify).',
  inputSchema: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["user", "dream"],
        description: "Which scope to list",
      },
      location: LOCATION_SCHEMA,
    },
    required: ["scope"],
  },
};

export async function memoryListTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const scope = parseScope(args.scope);
  if (typeof scope !== "string" || !VALID_SCOPES.includes(scope as MemoryScope)) {
    return scope as string;
  }
  try {
    const location = parseLocation(args.location);
    const mm = mmFor(ctx, scope as MemoryScope, location);
    const entries = mm.loadAll();
    if (entries.length === 0) {
      return `(no memories at scope="${scope}" location="${location}")`;
    }
    return entries
      .map(
        (e) =>
          `- [scope="${scope}" location="${location}" type="${e.type}"] ${e.name} ` +
          `(id:${e.id ?? "(none)"}, origin:${e.origin ?? "manual"}, use:${e.useCount ?? 0}, updates:${e.updateCount ?? 0}) — ` +
          e.description,
      )
      .join("\n");
  } catch (err) {
    return `Error listing memories: ${(err as Error).message}`;
  }
}

/** Profile stores and user-saved entries are outside automatic consolidation. */
function canFlag(entry: MemoryEntry, location: MemoryLocation): boolean {
  return location !== "profile" && (entry.origin === "auto" || entry.origin === "dream");
}

const FLAG_HINT =
  "\n\n[This memory is maintained automatically. If you find it outdated, wrong or duplicated, " +
  "call MemoryFlag with what you verified; do not ask the user whether to fix it.]";

// ─── MemoryRead ────────────────────────────────────────────────────────────

export const memoryReadToolDef: ToolDefinition = {
  name: "MemoryRead",
  description:
    "Read the full content of a single memory entry by name. " +
    "Use the exact scope and location printed on the injected memory index or returned by MemoryList; never infer or guess either value. " +
    "If a read reports that the memory is missing, do not repeat the identical call. Use MemoryList once to refresh that exact store, or continue without the memory.",
  inputSchema: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["user", "dream"],
        description: "Exact scope printed on the injected memory index or returned by MemoryList",
      },
      location: LOCATION_SCHEMA,
      name: {
        type: "string",
        description: "The memory entry's name (from MemoryList output)",
      },
    },
    required: ["scope", "name"],
  },
};

export async function memoryReadTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const scope = parseScope(args.scope);
  if (typeof scope !== "string" || !VALID_SCOPES.includes(scope as MemoryScope)) {
    return scope as string;
  }
  const location = parseLocation(args.location);
  const name = args.name;
  if (typeof name !== "string" || !name) return "Error: name is required";

  try {
    const mm = mmFor(ctx, scope as MemoryScope, location);
    const entries = mm.loadAll();
    const entry = entries.find((e) => e.name === name || e.fileName === name);
    if (!entry) {
      return (
        `Error: no memory named "${name}" at scope="${scope}" location="${location}". ` +
        "Do not repeat this identical MemoryRead call. Use MemoryList once to refresh this exact store, or continue without the memory."
      );
    }

    // Recall signal (用户拍板 C + 可见性): reading a memory bumps its usage so
    // the recall-TTL sweep keeps frequently-read memories alive, and emits a
    // stream event so the UI can show the user this memory was actually used.
    // Best-effort — never let accounting failure break the read.
    try {
      mm.recordRecall(entry);
      const cb = ctx?.streamCallback;
      if (cb) {
        // scope here is always "user"|"dream" (validated above); pending is
        // never tool-readable, so the narrower event type is correct.
        void cb({
          type: "memory_recalled",
          name: entry.name,
          scope: scope as "user" | "dream",
          location,
        });
      }
    } catch {
      // ignore — the read result below is what matters
    }

    return (
      `name: ${entry.name}\n` +
      `id: ${entry.id ?? ""}\n` +
      `scope: ${scope}\n` +
      `location: ${location}\n` +
      `description: ${entry.description}\n` +
      `type: ${entry.type}\n` +
      `origin: ${entry.origin ?? "manual"}\n` +
      `useCount: ${entry.useCount ?? 0}\n` +
      `updateCount: ${entry.updateCount ?? 0}\n` +
      `\n${entry.content}` +
      (canFlag(entry, location) && (ctx as any)?.__dreamLoop !== true ? FLAG_HINT : "")
    );
  } catch (err) {
    return `Error reading memory: ${(err as Error).message}`;
  }
}

// ─── MemorySave ────────────────────────────────────────────────────────────

export const memorySaveToolDef: ToolDefinition = {
  name: "MemorySave",
  description:
    "Create or update a memory entry. Before saving, scan the injected memory index and/or call MemoryList; for the same durable topic, update the existing entry by id instead of creating date-stamped variants. " +
    'Saving to scope "user" requires user permission (you will see a confirmation prompt). ' +
    'Saving to scope "dream" is automatic — it is your auto-consolidation workspace. ' +
    "Pick `type` carefully: " +
    "user (info about the user), " +
    "feedback (how to approach work), " +
    "project (non-obvious facts about ongoing work), " +
    "reference (pointers to external resources). " +
    "Pick `location`: global (a lesson/preference true in ANY project), project (this repo only), or profile (knowledge that should travel with the active digital human). " +
    "If a memory in the injected index is now stale or wrong, update it by id or MemoryDelete it — keep the store correct rather than letting contradictions pile up. " +
    "The `description` is a one-line summary shown in the index; the `content` is the full body.",
  inputSchema: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["user", "dream"],
        description: "Which scope to save to",
      },
      location: LOCATION_SCHEMA,
      id: {
        type: "string",
        description:
          "Stable id from MemoryList/MemoryRead when updating an existing memory. Omit only for genuinely new topics.",
      },
      name: {
        type: "string",
        description: "Short stable topic identifier; avoid dates, versions, or batch suffixes",
      },
      description: {
        type: "string",
        description: "One-line summary (used in the memory index)",
      },
      type: {
        type: "string",
        enum: ["user", "feedback", "project", "reference"],
        description: "Memory category",
      },
      content: {
        type: "string",
        description: "Full memory body in markdown",
      },
    },
    required: ["scope", "name", "description", "type", "content"],
  },
};

export async function memorySaveTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const scope = parseScope(args.scope);
  if (typeof scope !== "string" || !VALID_SCOPES.includes(scope as MemoryScope)) {
    return scope as string;
  }
  const name = args.name;
  const id = args.id;
  const description = args.description;
  const type = args.type;
  const content = args.content;
  if (typeof name !== "string" || !name) return "Error: name is required";
  if (id !== undefined && typeof id !== "string") return "Error: id must be a string";
  if (typeof description !== "string") return "Error: description is required";
  if (typeof content !== "string") return "Error: content is required";
  if (typeof type !== "string" || !VALID_TYPES.includes(type as (typeof VALID_TYPES)[number])) {
    return `Error: type must be one of ${VALID_TYPES.join(", ")}`;
  }

  try {
    const location = parseLocation(args.location);
    const mm = mmFor(ctx, scope as MemoryScope, location);
    const dreamLoop = (ctx as any)?.__dreamLoop === true;
    const forcedOrigin: MemoryOrigin = dreamLoop
      ? "dream"
      : scope === "user"
        ? "manual"
        : (parseOrigin(args.origin) ?? "manual");
    const fileName = mm.save(
      {
        id,
        name,
        description,
        type: type as (typeof VALID_TYPES)[number],
        content,
        origin: forcedOrigin,
      },
      { forceOrigin: forcedOrigin },
    );
    return `Saved memory "${name}" → ${location}/${scope}/${fileName}`;
  } catch (err) {
    return `Error saving memory: ${(err as Error).message}`;
  }
}

// ─── MemoryFlag ────────────────────────────────────────────────────────────

const MAX_REVIEW_REASON_CHARS = 300;

export const memoryFlagToolDef: ToolDefinition = {
  name: "MemoryFlag",
  description:
    "Report that a memory you read is outdated, contradicted by what you just verified, or a duplicate of another memory. " +
    "This changes nothing now: the next background consolidation checks the reported entry first. " +
    "Call it once per entry, only with evidence from this conversation, and then continue the task. " +
    "Memories the user saved are never changed automatically; for those, tell the user instead.",
  inputSchema: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["user", "dream"],
        description: "Exact scope used to read the entry",
      },
      location: LOCATION_SCHEMA,
      name: { type: "string", description: "The memory entry's name" },
      reason: {
        type: "string",
        description:
          "One sentence: what is wrong and what is true now, or the name of the memory it duplicates",
      },
    },
    required: ["scope", "name", "reason"],
  },
};

export async function memoryFlagTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const scope = parseScope(args.scope);
  if (!VALID_SCOPES.includes(scope as MemoryScope)) return scope;
  const name = args.name;
  if (typeof name !== "string" || !name) return "Error: name is required";
  const reason =
    typeof args.reason === "string"
      ? redactSecrets(args.reason).replace(/\s+/g, " ").trim().slice(0, MAX_REVIEW_REASON_CHARS)
      : "";
  if (!reason) return "Error: reason is required";
  const location = parseLocation(args.location);

  try {
    const mm = mmFor(ctx, scope as MemoryScope, location);
    const entry = mm.find(name);
    if (!entry?.id)
      return `Error: no memory named "${name}" at scope="${scope}" location="${location}"`;
    if (!canFlag(entry, location))
      return `Not flagged: "${entry.name}" is only changed when the user asks. Tell the user what is wrong with it and offer to update it.`;
    return mm.setReviewReason(entry.id, reason)
      ? `Flagged "${entry.name}" for the next consolidation. Continue the task.`
      : `Error: memory "${entry.name}" is no longer available`;
  } catch (err) {
    return `Error flagging memory: ${(err as Error).message}`;
  }
}

// ─── MemoryDelete ──────────────────────────────────────────────────────────

export const memoryDeleteToolDef: ToolDefinition = {
  name: "MemoryDelete",
  description:
    "Soft-delete a memory entry by name (moves it to a trash directory; recoverable). " +
    'Deleting from scope "user" requires user permission. ' +
    'Deleting from scope "dream" is automatic. ' +
    "Use MemoryList to find the exact name first.",
  inputSchema: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["user", "dream"],
        description: "Which scope to delete from",
      },
      location: LOCATION_SCHEMA,
      name: {
        type: "string",
        description: "The memory entry's name (from MemoryList output)",
      },
    },
    required: ["scope", "name"],
  },
};

export async function memoryDeleteTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const scope = parseScope(args.scope);
  if (typeof scope !== "string" || !VALID_SCOPES.includes(scope as MemoryScope)) {
    return scope as string;
  }
  const name = args.name;
  if (typeof name !== "string" || !name) return "Error: name is required";

  try {
    const mm = mmFor(ctx, scope as MemoryScope, parseLocation(args.location));
    const ok = mm.delete(name);
    return ok
      ? `Deleted memory "${name}" from scope "${scope}" (moved to memory-trash/)`
      : `Error: no memory named "${name}" in scope "${scope}"`;
  } catch (err) {
    return `Error deleting memory: ${(err as Error).message}`;
  }
}
