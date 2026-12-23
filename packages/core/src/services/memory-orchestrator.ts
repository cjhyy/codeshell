/**
 * MemoryOrchestrator — ties extract-memories and auto-dream into a single
 * end-of-session pipeline.
 *
 * Called by Engine.run() after the turn loop completes. Runs memory extraction
 * via a lightweight LLM call, then conditionally triggers auto-dream
 * consolidation. None of this blocks the Engine result.
 *
 * Dream uses a tool-call loop (not free-text JSON output) so the LLM can
 * incrementally inspect and modify the dream-scope workspace via the same
 * MemoryList/Read/Save/Delete tools the user-facing assistant has access to.
 * The caller supplies `runDream`, which owns the LLM client and tool registry
 * — orchestrator just decides WHEN to trigger.
 */

import {
  MemoryManager,
  resolveMemoryBaseDir,
  type MemoryEntry,
  type MemoryOrigin,
} from "../session/memory.js";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { lock } from "../utils/lockfile.js";
import {
  buildExtractionPromptSegments,
  parseExtractionResponse,
  type ExistingMemorySummary,
  type ExtractedMemory,
} from "./extract-memories.js";
import { joinMemoryPrompt, type MemoryPromptCachePlan } from "./memory-prompt-segments.js";
import type { MemoryTranscriptMessage } from "./memory-transcript.js";
import {
  SESSION_TRANSCRIPT_SYSTEM_PROMPT,
  sessionTranscriptCachePlan,
} from "./session-transcript-prompt.js";
import {
  buildWriteDecisionPromptSegments,
  memoriesWithBodyExcerpt,
  WRITE_DECISION_SYSTEM_PROMPT,
} from "./memory-write-decision-prompt.js";
import { extractJSON } from "../utils/json.js";
import { redactSecrets } from "../logging/sanitize-messages.js";
import {
  shouldAutoDream,
  recordSession,
  recordDreamComplete,
  sessionsSinceLastDream,
  buildDreamSystemPrompt,
  buildDreamUserPrompt,
} from "./auto-dream.js";
import {
  applyGlobalDreamPromotionGate,
  detectUserDirectGlobalPreference,
} from "./global-dream-promotion.js";
import { logger } from "../logging/logger.js";

export interface MemoryOrchestratorOptions {
  /** Revalidate the background task's session/ownership before calls and mutations. */
  assertCurrent?: () => void;
  /**
   * Lightweight LLM call — must be a non-streaming summarisation call.
   *
   * `userMsg` is always the complete prompt. When `options.cache` is present,
   * the same text is also available split into messages that the next call for
   * this session repeats unchanged plus one final changing message; a caller
   * with a message-based client should send those (in order, as user messages)
   * and place its prompt-cache boundary after the last stable one.
   */
  callLLM: (
    systemPrompt: string,
    userMsg: string,
    options?: { maxTokens: number; cache?: MemoryPromptCachePlan },
  ) => Promise<string>;
  /**
   * Auto-dream consolidation driver. Called when the dream cadence is due
   * (every N sessions, no more than once per 24h). Returns true if the dream
   * actually executed (so the orchestrator can record the timestamp); false
   * if the caller decided to skip (e.g. no memories to consolidate, headless
   * mode without LLM client, etc.).
   *
   * Implementation lives in Engine because it needs the LLM client and the
   * memory tool implementations — both of which are orchestrator-agnostic.
   */
  runDream?: (input: {
    systemPrompt: string;
    userPrompt: string;
    projectDir?: string;
    baseDir?: string;
  }) => Promise<boolean>;
  /** Project root; when set, memories are scoped per-project. */
  projectDir?: string;
  /** Explicit root shared by memory scopes, summaries and dream bookkeeping. */
  baseDir?: string;
  /** Optional manager whose root/project are inherited by the whole pipeline. */
  memoryManager?: MemoryManager;
  /**
   * Max memories to accept per extraction pass. From settings.memories.maxCount;
   * undefined → the built-in MAX_MEMORIES_PER_EXTRACTION default.
   */
  maxCount?: number;
  /**
   * From settings.memories.autoExtract. `false` skips step 1 (LLM memory
   * extraction) entirely — the user-curated store stops accumulating
   * extractor noise. Such a run changes nothing, so it does not count toward
   * the auto-dream cadence; a consolidation that is already due still runs.
   * Absent/true = extract (default behavior).
   */
  autoExtract?: boolean;
}

export interface MemoryOrchestratorResult {
  /** Number of new memory entries extracted and saved. */
  extracted: number;
  /** Whether this run added, updated or deleted a memory. */
  changed: boolean;
  /**
   * Whether extraction finished: it answered (with or without candidates) or
   * is turned off. False when the request failed, so a caller that tracks how
   * far the conversation has been read can offer the same stretch again.
   */
  completed: boolean;
  /** Whether the auto-dream consolidation was triggered. */
  dreamTriggered: boolean;
  /** Names of memories moved to trash after their automatic-memory probation. */
  pruned: string[];
}

type MemoryLocation = "project" | "global";
type WriteAction = "ADD" | "UPDATE" | "DELETE" | "NOOP";

interface WriteDecision {
  action: WriteAction;
  target?: {
    id?: string;
    location: MemoryLocation;
    scope: "dream" | "user";
  };
  memory: ExtractedMemory;
  reason: string;
  guardedManual?: boolean;
}

interface MemoryCandidateSummary extends ExistingMemorySummary {
  entry: MemoryEntry;
  location: MemoryLocation;
  memoryScope: "user" | "dream";
  origin: MemoryOrigin;
}

class MemoryMaintenanceCustodyError extends Error {
  constructor(cause: unknown) {
    super("Memory maintenance is no longer current", { cause });
    this.name = "MemoryMaintenanceCustodyError";
  }
}

export class MemoryOrchestrator {
  private readonly projectDir?: string;
  private readonly baseDir?: string;

  private assertCurrent(): void {
    try {
      this.options.assertCurrent?.();
    } catch (error) {
      throw new MemoryMaintenanceCustodyError(error);
    }
  }

  private readonly callLLM: MemoryOrchestratorOptions["callLLM"] = async (...args) => {
    this.assertCurrent();
    try {
      const response = await this.options.callLLM(...args);
      this.assertCurrent();
      return response;
    } catch (error) {
      this.assertCurrent();
      throw error;
    }
  };

  constructor(private readonly options: MemoryOrchestratorOptions) {
    const storage = options.memoryManager?.getStorageContext();
    if (
      storage &&
      options.baseDir !== undefined &&
      resolve(resolveMemoryBaseDir(options.baseDir)) !== resolve(storage.baseDir)
    )
      throw new Error("MemoryOrchestrator baseDir conflicts with injected storage");
    if (
      storage &&
      options.projectDir !== undefined &&
      (!storage.projectDir || resolve(options.projectDir) !== resolve(storage.projectDir))
    )
      throw new Error("MemoryOrchestrator projectDir conflicts with injected storage");
    this.projectDir = storage ? storage.projectDir : options.projectDir;
    // No explicit storage keeps legacy summary HOME routing; explicit/injected
    // storage binds every auxiliary operation to the same root.
    this.baseDir =
      options.baseDir !== undefined ? resolveMemoryBaseDir(options.baseDir) : storage?.baseDir;
  }

  /**
   * Run the end-of-session memory pipeline.
   *
   *  1. Extract durable memories from the transcript (extract-memories)
   *  2. Count the run toward auto-dream when it changed the store
   *  3. Conditionally trigger auto-dream consolidation
   *  4. Retire expired unread automatic dream entries
   */
  async run(
    transcript: MemoryTranscriptMessage[],
    sessionId: string,
  ): Promise<MemoryOrchestratorResult> {
    this.assertCurrent();
    const mm =
      this.options.memoryManager ??
      new MemoryManager({ projectDir: this.projectDir, baseDir: this.baseDir });
    const storage = mm.getStorageContext();
    const startTime = Date.now();

    // --------------- 1. Extract durable memories ---------------
    // settings.memories.autoExtract=false skips the extractor entirely (the
    // curated store stops accumulating noise); a due dream still runs.
    let extracted = 0;
    let changed = false;
    let completed = true;
    if (this.options.autoExtract === false) {
      logger.info("memory.extraction_skipped", { sessionId, reason: "autoExtract=false" });
    } else
      try {
        let t = Date.now();
        const existing = collectExistingMemorySummaries(mm, storage);
        const loadMs = Date.now() - t;
        t = Date.now();
        const extractionPrompt = buildExtractionPromptSegments(transcript, existing);
        const promptMs = Date.now() - t;
        t = Date.now();
        // The transcript is sent as a stable prefix under its own cache scope,
        // so the next run for this session can read this call's cached prefix.
        const response = await this.callLLM(
          SESSION_TRANSCRIPT_SYSTEM_PROMPT,
          joinMemoryPrompt(extractionPrompt),
          { maxTokens: 3072, cache: sessionTranscriptCachePlan(extractionPrompt) },
        );
        const llmMs = Date.now() - t;
        t = Date.now();
        const entries = parseExtractionResponse(response, this.options.maxCount);
        const parseMs = Date.now() - t;
        t = Date.now();
        let decisionContext = existing;
        let refreshDecisionContext = false;
        let globalDreamCount = 0;
        let pendingGlobalCount = 0;
        let projectDreamCount = 0;
        let addCount = 0;
        let updateCount = 0;
        let noopCount = 0;
        let deleteCount = 0;
        let guardedManualCount = 0;
        const userDirectGlobal = detectUserDirectGlobalPreference(transcript);
        for (const entry of entries) {
          // Reload the actual result of preceding writes, including assigned
          // IDs, updated bodies and deleted entries. Global ADD uses a gate, so
          // its visible evidence may live in a different store than requested.
          if (refreshDecisionContext) {
            decisionContext = collectExistingMemorySummaries(mm, storage);
          }
          let memoryChanged = false;
          const redactedEntry: ExtractedMemory = {
            ...entry,
            description: redactSecrets(entry.description),
            content: redactSecrets(entry.content),
          };
          const decision = await decideWriteAction(redactedEntry, decisionContext, this.callLLM);
          this.assertCurrent();

          switch (decision.action) {
            case "ADD": {
              const isGlobal = redactedEntry.scope === "global";
              if (isGlobal) {
                this.assertCurrent();
                const promotion = applyGlobalDreamPromotionGate({
                  ...storage,
                  candidate: redactedEntry,
                  userDirectGlobal,
                });
                if (promotion.projectEvidenceSaved) projectDreamCount++;
                if (promotion.pendingSuggested) pendingGlobalCount++;
                if (promotion.promoted) globalDreamCount++;
                memoryChanged = promotion.projectEvidenceSaved || promotion.promoted;
                addCount++;
                break;
              }
              const target = memoryManagerForDecision("project", "dream", storage);
              this.assertCurrent();
              target.save(
                {
                  type: redactedEntry.type,
                  name: redactedEntry.name,
                  description: redactedEntry.description,
                  content: redactedEntry.content,
                  origin: "auto",
                  ...(isGlobal && this.projectDir ? { originProject: this.projectDir } : {}),
                },
                { forceOrigin: "auto" },
              );
              if (isGlobal) globalDreamCount++;
              else projectDreamCount++;
              memoryChanged = true;
              addCount++;
              break;
            }
            case "UPDATE": {
              const targetId = decision.target?.id;
              if (!targetId) {
                noopCount++;
                break;
              }
              const location = decision.target?.location ?? redactedEntry.scope;
              const target = memoryManagerForDecision(location, "dream", storage);
              const existingTarget = target.findById(targetId);
              if (!existingTarget || !target.isOwnedBy(existingTarget, ["auto", "dream"])) {
                noopCount++;
                guardedManualCount += existingTarget?.origin === "manual" ? 1 : 0;
                break;
              }
              this.assertCurrent();
              target.save(
                {
                  id: targetId,
                  type: redactedEntry.type,
                  name: redactedEntry.name,
                  description: redactedEntry.description,
                  content: redactedEntry.content,
                  origin: existingTarget.origin ?? "auto",
                  pinned: existingTarget.pinned,
                  createdAt: existingTarget.createdAt,
                  useCount: existingTarget.useCount,
                  lastUsedAt: existingTarget.lastUsedAt,
                  originProject: existingTarget.originProject,
                },
                { forceOrigin: existingTarget.origin ?? "auto" },
              );
              if (location === "global") globalDreamCount++;
              else projectDreamCount++;
              memoryChanged = true;
              updateCount++;
              break;
            }
            case "DELETE": {
              const targetId = decision.target?.id;
              const location = decision.target?.location ?? redactedEntry.scope;
              const target = memoryManagerForDecision(location, "dream", storage);
              if (!targetId) {
                noopCount++;
                break;
              }
              this.assertCurrent();
              const deleteResult = target.deleteIfOwned(targetId, ["auto", "dream"]);
              if (deleteResult === "deleted") {
                memoryChanged = true;
                deleteCount++;
              } else {
                noopCount++;
                if (deleteResult === "protected") guardedManualCount++;
              }
              break;
            }
            case "NOOP":
              noopCount++;
              if (decision.guardedManual) guardedManualCount++;
              break;
          }
          refreshDecisionContext = memoryChanged;
          changed ||= memoryChanged;
        }
        const saveMs = Date.now() - t;
        extracted = entries.length;
        logger.info("memory.extraction_done", {
          sessionId,
          extracted,
          globalDreamCount,
          pendingGlobalCount,
          projectDreamCount,
          addCount,
          updateCount,
          noopCount,
          deleteCount,
          guardedManualCount,
          elapsedMs: Date.now() - startTime,
          loadMs,
          promptMs,
          llmMs,
          parseMs,
          saveMs,
          existingCount: existing.length,
          transcriptMessages: transcript.length,
          responseChars: response.length,
        });
      } catch (err) {
        if (err instanceof MemoryMaintenanceCustodyError) throw err;
        this.assertCurrent();
        completed = false;
        logger.warn("memory.extraction_failed", {
          sessionId,
          error: (err as Error).message,
        });
      }

    // --------------- 2. Record a store change for auto-dream tracking ---------------
    // The cadence counts runs that changed the store, not runs: an unchanged
    // store has nothing new to consolidate.
    this.assertCurrent();
    if (changed) recordSession(storage.baseDir);

    // --------------- 3. Auto-dream consolidation ---------------
    // Drives a tool-call loop in the caller (Engine.runDream) so the LLM can
    // list/read/save/delete dream-scope memories via the same Memory* tools
    // the user-facing assistant uses. Skipped when:
    //   - the cadence isn't due yet (shouldAutoDream returns false)
    //   - the caller didn't wire a runDream driver (e.g. headless tests)
    //   - the workspace is empty (nothing to consolidate)
    //   - another process or session is consolidating right now
    const dreamTriggered = this.options.runDream
      ? await runDueDream({
          projectDir: this.projectDir,
          baseDir: storage.baseDir,
          sessionId,
          assertCurrent: () => this.assertCurrent(),
          runDream: this.options.runDream,
        })
      : false;

    const pruned: string[] = [];
    try {
      const roots = storage.projectDir ? [storage.projectDir, undefined] : [undefined];
      for (const projectDir of roots) {
        this.assertCurrent();
        const dream = new MemoryManager({
          baseDir: storage.baseDir,
          projectDir,
          scope: "dream",
          beforeWrite: () => this.assertCurrent(),
        });
        pruned.push(...dream.pruneExpiredAutomaticMemories());
      }
      if (pruned.length) logger.info("memory.probation_pruned", { sessionId, pruned });
    } catch (err) {
      if (err instanceof MemoryMaintenanceCustodyError) throw err;
      this.assertCurrent();
      logger.warn("memory.probation_sweep_failed", { sessionId, error: (err as Error).message });
    }

    return { extracted, changed, completed, dreamTriggered, pruned };
  }
}

/**
 * Consolidate when the cadence is due. A failure is logged and leaves the
 * cadence due, so a later closure tries again; only lost ownership throws.
 */
export async function runDueDream(input: {
  projectDir?: string;
  baseDir?: string;
  sessionId: string;
  assertCurrent?: () => void;
  runDream: NonNullable<MemoryOrchestratorOptions["runDream"]>;
}): Promise<boolean> {
  const { projectDir, sessionId } = input;
  const baseDir = resolveMemoryBaseDir(input.baseDir);
  const assertCurrent = () => input.assertCurrent?.();
  if (!shouldAutoDream(undefined, baseDir)) return false;
  const startTime = Date.now();
  let done = false;
  try {
    await withDreamLease(baseDir, async () => {
      // Whoever held the lease before may have just consolidated.
      if (!shouldAutoDream(undefined, baseDir)) return;
      const mm = new MemoryManager({ projectDir, baseDir });
      // Dream sees project user/ (read-only context) + project dream/
      // (workspace) + global dream/ (cross-project workspace it also cleans).
      const userMems = mm.loadScope("user");
      const dreamMems = mm.loadScope("dream");
      const globalDreamMems = projectDir
        ? new MemoryManager({ baseDir, scope: "dream" }).loadAll()
        : [];
      if (userMems.length + dreamMems.length + globalDreamMems.length === 0) return;
      // Snapshot the cadence counter BEFORE the (async) run so sessions that
      // finish while it is in flight are carried into the next cycle rather
      // than being zeroed away on completion.
      const consumed = sessionsSinceLastDream(baseDir);
      assertCurrent();
      const ran = await input.runDream({
        systemPrompt: buildDreamSystemPrompt(),
        userPrompt: buildDreamUserPrompt(userMems, dreamMems, globalDreamMems),
        projectDir,
        baseDir,
      });
      assertCurrent();
      if (!ran) return;
      recordDreamComplete(consumed, baseDir);
      done = true;
      logger.info("memory.auto_dream_done", {
        sessionId,
        userMemoryCount: userMems.length,
        dreamMemoryCount: dreamMems.length,
        elapsedMs: Date.now() - startTime,
      });
    });
  } catch (err) {
    if (err instanceof MemoryMaintenanceCustodyError) throw err;
    assertCurrent();
    logger.warn("memory.auto_dream_failed", { sessionId, error: (err as Error).message });
  }
  return done;
}

/** One consolidation at a time across processes; skipped, not queued, when held. */
async function withDreamLease(baseDir: string, operation: () => Promise<void>): Promise<void> {
  mkdirSync(baseDir, { recursive: true });
  let compromised = false;
  let release: () => Promise<void>;
  try {
    release = await lock(join(baseDir, "auto-dream"), {
      realpath: false,
      lockfilePath: join(baseDir, ".auto-dream.lock"),
      stale: 60_000,
      retries: 0,
      onCompromised: () => {
        compromised = true;
      },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKED") return;
    throw error;
  }
  try {
    await operation();
  } finally {
    if (!compromised) await release();
  }
}

function memoryManagerForDecision(
  location: MemoryLocation,
  scope: "user" | "dream",
  storage: Readonly<{ baseDir: string; projectDir?: string }>,
): MemoryManager {
  return new MemoryManager({
    baseDir: storage.baseDir,
    projectDir: location === "project" ? storage.projectDir : undefined,
    scope,
  });
}

function collectExistingMemorySummaries(
  projectUserManager: MemoryManager,
  storage: Readonly<{ baseDir: string; projectDir?: string }>,
): MemoryCandidateSummary[] {
  const seen = new Set<string>();
  const out: MemoryCandidateSummary[] = [];
  const add = (entries: MemoryEntry[], location: MemoryLocation, memoryScope: "user" | "dream") => {
    for (const entry of entries) {
      const key = `${location}:${memoryScope}:${entry.fileName}:${entry.id ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: entry.id,
        name: entry.name,
        type: entry.type,
        description: entry.description,
        location,
        memoryScope,
        origin: entry.origin ?? "manual",
        pinned: entry.pinned,
        useCount: entry.useCount,
        updateCount: entry.updateCount,
        updatedAt: entry.updatedAt,
        entry,
      });
    }
  };

  add(projectUserManager.loadScope("user"), "project", "user");
  add(memoryManagerForDecision("project", "dream", storage).loadAll(), "project", "dream");
  add(memoryManagerForDecision("global", "dream", storage).loadAll(), "global", "dream");
  add(memoryManagerForDecision("global", "user", storage).loadAll(), "global", "user");

  return out
    .sort((a, b) => {
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return bTime - aTime;
    })
    .slice(0, 120);
}

async function decideWriteAction(
  candidate: ExtractedMemory,
  existing: MemoryCandidateSummary[],
  callLLM: MemoryOrchestratorOptions["callLLM"],
): Promise<WriteDecision> {
  const fallback = fallbackWriteDecision(candidate, existing);
  const related = rankRelated(candidate, existing)
    .slice(0, 40)
    .map((r) => r.summary);
  const llmDecision = await askLLMForWriteDecision(candidate, existing, related, callLLM);
  if (!llmDecision) return fallback;

  // Only a related memory whose body the model was shown may be updated or
  // deleted; any other target falls back to the deterministic decision.
  const target = llmDecision.target?.id
    ? memoriesWithBodyExcerpt(related).find((m) => m.id === llmDecision.target?.id)
    : undefined;
  if ((llmDecision.action === "UPDATE" || llmDecision.action === "DELETE") && target) {
    if (target.origin === "manual") {
      return {
        action: "NOOP",
        memory: candidate,
        reason: "manual memory is protected",
        guardedManual: true,
      };
    }
    if (target.memoryScope === "dream" && (target.origin === "auto" || target.origin === "dream")) {
      return {
        ...llmDecision,
        memory: candidate,
        target: {
          id: target.id,
          location: target.location,
          scope: "dream",
        },
      };
    }
  }

  // Downgrade unsafe or duplicate ADDs using the deterministic guard.
  if (llmDecision.action === "ADD" && fallback.action !== "ADD") return fallback;
  if (llmDecision.action === "NOOP") return { ...llmDecision, memory: candidate };
  if (llmDecision.action === "ADD") return { ...llmDecision, memory: candidate };
  return fallback;
}

async function askLLMForWriteDecision(
  candidate: ExtractedMemory,
  existing: MemoryCandidateSummary[],
  related: MemoryCandidateSummary[],
  callLLM: MemoryOrchestratorOptions["callLLM"],
): Promise<WriteDecision | null> {
  if (related.length === 0) return null;
  try {
    const prompt = buildWriteDecisionPromptSegments(candidate, existing, related);
    const response = await callLLM(WRITE_DECISION_SYSTEM_PROMPT, joinMemoryPrompt(prompt), {
      maxTokens: 1024,
      cache: { purpose: "memory-write-decision", ...prompt },
    });
    const parsed = JSON.parse(extractJSON(response));
    const action = typeof parsed.action === "string" ? parsed.action.toUpperCase() : "";
    if (!["ADD", "UPDATE", "DELETE", "NOOP"].includes(action)) return null;
    const location =
      parsed.target?.location === "global" || parsed.target?.location === "project"
        ? parsed.target.location
        : candidate.scope;
    const scope = parsed.target?.scope === "user" ? "user" : "dream";
    return {
      action: action as WriteAction,
      target: parsed.target?.id ? { id: String(parsed.target.id), location, scope } : undefined,
      memory: candidate,
      reason: typeof parsed.reason === "string" ? parsed.reason : "llm decision",
    };
  } catch (error) {
    if (error instanceof MemoryMaintenanceCustodyError) throw error;
    return null;
  }
}

function fallbackWriteDecision(
  candidate: ExtractedMemory,
  existing: MemoryCandidateSummary[],
): WriteDecision {
  const ranked = rankRelated(candidate, existing);
  const strong = ranked.filter((m) => m.score >= 0.55 || m.canonicalMatch);
  const manual = strong.find((m) => m.summary.origin === "manual");
  if (manual) {
    return {
      action: "NOOP",
      memory: candidate,
      reason: `same topic as manual memory ${manual.summary.id ?? manual.summary.name}`,
      guardedManual: true,
    };
  }

  // Similar words cannot prove that a new fact supersedes an old one: word
  // order, negation and numeric identifiers all matter. Only an exact repeat
  // is safe to suppress without an explicit LLM UPDATE decision.
  const duplicate = existing.find(
    (m) =>
      m.location === candidate.scope &&
      m.memoryScope === "dream" &&
      (m.origin === "auto" || m.origin === "dream") &&
      m.type === candidate.type &&
      m.name === candidate.name &&
      m.description === candidate.description &&
      m.entry.content === candidate.content,
  );
  if (duplicate) {
    return {
      action: "NOOP",
      memory: candidate,
      reason: `identical auto/dream memory ${duplicate.id ?? duplicate.name}`,
    };
  }

  return { action: "ADD", memory: candidate, reason: "new automatic candidate" };
}

function rankRelated(
  candidate: ExtractedMemory,
  existing: MemoryCandidateSummary[],
): Array<{
  summary: MemoryCandidateSummary;
  score: number;
  canonicalMatch: boolean;
}> {
  const candidateText = `${candidate.name} ${candidate.description}`;
  const candidateKey = canonicalKey(candidateText);
  const candidateTokens = tokenSet(candidateText);
  return existing
    .map((summary) => {
      const existingText = `${summary.name} ${summary.description}`;
      const existingKey = canonicalKey(existingText);
      const existingTokens = tokenSet(existingText);
      return {
        summary,
        score: tokenOverlap(candidateTokens, existingTokens),
        canonicalMatch: candidateKey.length > 0 && candidateKey === existingKey,
      };
    })
    .sort((a, b) => {
      if (a.canonicalMatch !== b.canonicalMatch) return a.canonicalMatch ? -1 : 1;
      if (a.score !== b.score) return b.score - a.score;
      const aOwned = a.summary.origin === "auto" || a.summary.origin === "dream" ? 1 : 0;
      const bOwned = b.summary.origin === "auto" || b.summary.origin === "dream" ? 1 : 0;
      if (aOwned !== bOwned) return bOwned - aOwned;
      const aTime = a.summary.updatedAt ? new Date(a.summary.updatedAt).getTime() : 0;
      const bTime = b.summary.updatedAt ? new Date(b.summary.updatedAt).getTime() : 0;
      return bTime - aTime;
    });
}

function canonicalKey(text: string): string {
  return [...tokenSet(text)].sort().join(" ");
}

function tokenSet(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{8}\b/g, " ")
    .replace(/\b(today|yesterday|tomorrow|本轮|今天|昨天|明天)\b/g, " ")
    .replace(/\bv\d+\b/g, " ")
    .replace(/\b(batch|fix-batch)-\d+\b/g, " ")
    .replace(/\b[a-f0-9]{7,}\b/g, " ")
    .replace(/[\d]+/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ");
  const stop = new Set([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "memory",
    "memories",
    "should",
    "must",
    "不要",
    "需要",
    "已经",
  ]);
  return new Set(
    normalized
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 2 && !stop.has(t)),
  );
}

function tokenOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared++;
  }
  return shared / Math.min(a.size, b.size);
}
