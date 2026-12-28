/**
 * Extract Memories service — extract durable memories from session transcripts.
 *
 * Runs at the end of a query loop to identify important information
 * worth persisting across sessions.
 */

import { joinMemoryPrompt, type MemoryPromptSegments } from "./memory-prompt-segments.js";
import type { MemoryTranscriptMessage } from "./memory-transcript.js";
import { sessionTranscriptPromptSegments } from "./session-transcript-prompt.js";

export interface ExtractedMemory {
  type: "user" | "feedback" | "project" | "reference";
  /**
   * Storage location (用户拍板). "global" = a general lesson/preference that
   * still holds in a different project (→ ~/.code-shell/memory). "project" =
   * specific to the current repo (→ project-memory/<key>). Decided by the
   * extracting LLM. Missing/invalid → "project" (conservative: don't pollute
   * the global layer with one-off events).
   */
  scope: "global" | "project";
  name: string;
  description: string;
  content: string;
}

export interface ExistingMemorySummary {
  id?: string;
  name: string;
  type: string;
  description: string;
  location?: "project" | "global";
  memoryScope?: "user" | "dream";
  origin?: "manual" | "auto" | "dream";
  pinned?: boolean;
  useCount?: number;
  updateCount?: number;
  updatedAt?: string;
}

/**
 * The extraction task. It follows the conversation (session-transcript-prompt.ts):
 * the conversation is the cacheable prefix and the task comes last.
 */
const EXTRACTION_TASK = `## Task: memory extraction
Act as a memory extraction assistant. Extract only durable, reusable information worth carrying into future sessions.

Analyze the conversation above and extract any information worth remembering for future sessions.

## Instructions
Identify candidate information that may be saved as persistent memories. The extractor only proposes candidates; code will route automatic candidates into dream memory first, never directly into user memory. Categories (type):
- **user**: Information about the user's role, preferences, or expertise
- **feedback**: Guidance about how to approach work (corrections or confirmations)
- **project**: Non-obvious facts about ongoing work, goals, or decisions
- **reference**: Pointers to external resources or systems

Also decide each memory's storage SCOPE. **Be VERY conservative about "global" — default to "project".**
- **global** (RARE — strong bar): ONLY a general working principle, durable user preference, or fact about WHO THE USER IS that would be useful in literally ANY project or task. Examples that qualify: "the user prefers Chinese replies", "always grep for consumers before declaring code dead", "git subprocess args need a -- separator".
  - A concrete task's setup or domain data is NOT global even though it isn't tied to a code repo. Counter-examples that are **project, NOT global**: a specific daily-news / morning-briefing workflow and its data sources; how to log into a specific website; a particular model's config parameters; one integration's auth choice. These are task/domain specifics → "project".
- **project** (DEFAULT): anything specific to this repo, this task, or this domain — including the counter-examples above.
- The test for global: "is this a general way-of-working or who-the-user-is that applies across EVERY project?" Only then global. When in any doubt → project.

Rules:
- Extract AT MOST 2 memories per session. Prefer 0 to a marginal one — most sessions are noise.
- Keep each memory concise: name at most 80 characters, description at most 120 characters, and content at most 400 characters. Complete the JSON array within the response budget.
- Respect the latest corrections and outcomes in the conversation. Omitted material is unavailable; do not reconstruct it.
- AT MOST 1 of the extracted memories may be "global". The global layer is injected every session, so keep it tiny and high-value. If two candidates both seem global, keep the single most universal one global and make the other "project".
- Only extract information that would be useful in FUTURE conversations
- Do not duplicate existing memories (re-read the "Existing Memories" list below carefully).
- If an existing auto/dream memory has the same durable topic, reuse that topic in the candidate instead of creating a date-stamped variant; the write decision layer will update the existing id.
- Manual user memories are read-only curated memories. Do not re-extract the same topic just because the wording or date differs.
- Avoid dates, version stamps, batch names, and progress-snapshot suffixes in names. Names should be stable topic identifiers, not "today" variants.
- Do not extract code patterns, file structures, or git history (derivable from code)
- Do not extract ephemeral task details, progress snapshots, or in-flight work state — those belong in the conversation, not memory
- Do not extract one-off research products (news reports, AI industry summaries, slide deck content, daily progress dumps) — they're done and not "durable, reusable information"
- NEVER include secrets: API keys, tokens, passwords, private URLs with credentials. If the durable fact involves a credential, describe WHERE it lives (e.g. "key is in .env as FOO_KEY"), never the value itself
- Each memory should have a clear, specific description`;

const EXTRACTION_RESPONSE_FORMAT = `Respond with a JSON array of objects with fields: type, scope, name, description, content
(scope must be "global" or "project")
If nothing worth remembering, respond with an empty array: []`;

/**
 * The extraction prompt in cache order: the shared conversation prefix
 * (append-only between calls for one session), then the task instructions,
 * the existing memories and the response format.
 */
export function buildExtractionPromptSegments(
  transcript: readonly MemoryTranscriptMessage[],
  existingMemories: ExistingMemorySummary[],
): MemoryPromptSegments {
  const existingList =
    existingMemories.length > 0
      ? existingMemories
          .map((m) => {
            const meta = [
              m.id ? `id:${m.id}` : null,
              m.location ? `location:${m.location}` : null,
              m.memoryScope ? `scope:${m.memoryScope}` : null,
              m.origin ? `origin:${m.origin}` : null,
              typeof m.useCount === "number" ? `use:${m.useCount}` : null,
              typeof m.updateCount === "number" ? `updates:${m.updateCount}` : null,
            ]
              .filter(Boolean)
              .join(", ");
            return `  - [${m.type}] ${m.name}${meta ? ` (${meta})` : ""}: ${m.description}`;
          })
          .join("\n")
      : "  (none)";

  return sessionTranscriptPromptSegments(
    transcript,
    `${EXTRACTION_TASK}\n\n## Existing Memories\n${existingList}\n\n${EXTRACTION_RESPONSE_FORMAT}`,
  );
}

/**
 * Build the prompt for extracting memories from a conversation.
 */
export function buildExtractionPrompt(
  transcript: readonly MemoryTranscriptMessage[],
  existingMemories: ExistingMemorySummary[],
): string {
  return joinMemoryPrompt(buildExtractionPromptSegments(transcript, existingMemories));
}

/** Max memories to accept from a single extraction pass. Code-side cap that
 *  enforces the same limit the prompt asks for — the model occasionally
 *  ignores prompt rules, but this guarantees the cap. */
export const MAX_MEMORIES_PER_EXTRACTION = 2;

/**
 * Parse extracted memories from LLM response.
 *
 * `maxCount` caps how many memories are accepted from one pass (the code-side
 * guarantee of the prompt rule). Defaults to MAX_MEMORIES_PER_EXTRACTION; a
 * caller can pass `settings.memories.maxCount` to tune it. Non-positive or
 * absent → the default.
 */
export function parseExtractionResponse(response: string, maxCount?: number): ExtractedMemory[] {
  const cap =
    typeof maxCount === "number" && maxCount > 0
      ? Math.floor(maxCount)
      : MAX_MEMORIES_PER_EXTRACTION;
  try {
    // Find JSON array in response
    const start = response.indexOf("[");
    const end = response.lastIndexOf("]");
    if (start < 0 || end < start) return [];

    const parsed = JSON.parse(response.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];

    const valid = parsed
      .filter(
        (m: unknown): m is Omit<ExtractedMemory, "scope"> & { scope?: unknown } =>
          typeof m === "object" &&
          m !== null &&
          typeof (m as any).type === "string" &&
          typeof (m as any).name === "string" &&
          typeof (m as any).description === "string" &&
          typeof (m as any).content === "string" &&
          ["user", "feedback", "project", "reference"].includes((m as any).type),
      )
      // Normalize scope: only "global" survives as global; everything else
      // (absent, "project", typos) → "project" — never promote to global by accident.
      .map(
        (m): ExtractedMemory => ({
          type: m.type,
          scope: m.scope === "global" ? "global" : "project",
          name: m.name,
          description: m.description,
          content: m.content,
        }),
      );

    // Compare the complete normalized structure before caps or global demotion.
    // Exact repeats must not crowd out distinct facts; text, whitespace, case
    // and word order stay untouched, so this makes no semantic merge decisions.
    const seen = new Set<string>();
    const unique = valid.filter((memory) => {
      const key = JSON.stringify(memory);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Hard cap (用户拍板 克制): at most 1 global per extraction. The prompt asks
    // for this, but the model may ignore it — enforce in code. Keep the first
    // global as-is; demote any further globals to project.
    let globalSeen = false;
    const capped = unique.map((m) => {
      if (m.scope !== "global") return m;
      if (globalSeen) return { ...m, scope: "project" as const };
      globalSeen = true;
      return m;
    });

    return capped.slice(0, cap);
  } catch {
    return [];
  }
}
