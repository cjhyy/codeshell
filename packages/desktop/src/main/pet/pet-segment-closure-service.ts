/**
 * pet-segment-closure-service — distill a just-closed Mimi topic segment.
 *
 * When a long-idle boundary closes a topic segment, this service turns that
 * segment's slice of the Mimi conversation into ONE journal entry (title +
 * summary) plus up to two durable memory candidates. Model-context archival is
 * performed independently at the boundary turn's pre-model safe point; this is
 * the single aux-model touch point for the journal + auto-memory feature.
 *
 * The LLM plumbing mirrors pet-summary-service: read settings fresh, resolve the
 * aux text model (falling back to defaults.text via resolveLLMConfigForTag),
 * build a one-shot client, and make a single tool-less createMessage call. All
 * heavy lifting (window location, prompt build, response parse) is delegated to
 * the pure primitives in @cjhyy/code-shell-pet so this file stays effect-only.
 */
import {
  SettingsManager,
  createLLMClient,
  resolveAuxKey,
  resolveLLMConfigForTag,
} from "@cjhyy/code-shell-core";
import { join, dirname } from "node:path";
import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import {
  MIN_CLOSURE_MESSAGES,
  SEGMENT_CLOSURE_SYSTEM_PROMPT,
  buildClosureInput,
  locateClosureWindow,
  parseClosureResponse,
  type ClosureExtraction,
  type ClosureMessage,
} from "@cjhyy/code-shell-pet";
import type { PetJournalStore } from "./pet-journal-store.js";
import type { PetMemoryStore } from "./pet-memory-store.js";
import { dlog } from "../desktop-logger.js";
import { withDesktopSessionModelTrace } from "../auxiliary-model-tracing.js";

export interface SegmentClosureInput {
  /** The segment that just closed (source of the journal entry + memory backlink). */
  segmentId: string;
  /** Client-message-id the closed segment began at; undefined ⇒ window starts at 0. */
  closingBoundaryMessageId?: string;
  /** Client-message-id of the newly opened segment (exclusive end); undefined ⇒ end. */
  nextBoundaryMessageId?: string;
  startedAt: number;
  endedAt: number;
}

export interface SegmentClosureResult {
  range: { start: number; end: number };
}

/** Redact obvious secrets before the slice is sent to the aux model. */
function sanitize(text: string): string {
  return text
    .replace(/\b(?:sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9]{16,}\b/g, "[secret]")
    .replace(/\b[A-Za-z0-9]{32,}\b/g, (match) => (/^\d+$/.test(match) ? match : "[secret]"));
}

/** Read the pet transcript's ordered user/assistant messages for range math. */
async function defaultReadMessages(transcriptPath: string): Promise<ClosureMessage[]> {
  const dir = dirname(transcriptPath);
  const root = dirname(dir);
  const parent = await lstat(root);
  const session = await lstat(dir);
  if (!parent.isDirectory() || !session.isDirectory()) return [];
  const file = await open(
    transcriptPath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  const current = async () => {
    const [p, d, entry, fd] = await Promise.all([
      lstat(root),
      lstat(dir),
      lstat(transcriptPath),
      file.stat(),
    ]);
    return (
      p.isDirectory() &&
      p.dev === parent.dev &&
      p.ino === parent.ino &&
      d.isDirectory() &&
      d.dev === session.dev &&
      d.ino === session.ino &&
      entry.isFile() &&
      fd.isFile() &&
      entry.dev === fd.dev &&
      entry.ino === fd.ino
    );
  };
  let text: string;
  try {
    if (!(await current())) return [];
    text = await file.readFile("utf8");
    if (!(await current())) return [];
  } finally {
    await file.close();
  }
  const messages: ClosureMessage[] = [];
  let droppedClientMessageIds: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let event: { type?: string; data?: Record<string, unknown> };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.type !== "message") continue;
    const data = event.data ?? {};
    const role = data.role;
    if (role !== "user" && role !== "assistant") continue;
    // Injected synthetic user turns (background-job notifications) are not real
    // conversation and must not shift indices relative to Engine.toMessages.
    // A keyed injected turn (a resumed follow-up wake) can still be a topic
    // boundary, so keep its id as an alias for the next kept message.
    if (role === "user" && data.injected === true) {
      if (typeof data.clientMessageId === "string") {
        droppedClientMessageIds.push(data.clientMessageId);
      }
      continue;
    }
    messages.push({
      role,
      text: contentText(data.content),
      ...(typeof data.clientMessageId === "string"
        ? { clientMessageId: data.clientMessageId }
        : {}),
      ...(droppedClientMessageIds.length > 0
        ? { precedingClientMessageIds: droppedClientMessageIds }
        : {}),
    });
    droppedClientMessageIds = [];
  }
  return messages;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: "text"; text: string } =>
          Boolean(block) &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join("");
  }
  return "";
}

function createDefaultGenerate(cwd: string): (input: string) => Promise<ClosureExtraction | null> {
  return async (input: string): Promise<ClosureExtraction | null> => {
    const settings = new SettingsManager(cwd, "full").get();
    const auxId = resolveAuxKey(settings);
    const resolved = resolveLLMConfigForTag(settings, "text", auxId);
    if (!resolved) {
      dlog("main", "pet.closure.no-model", {});
      return null;
    }
    const client = await createLLMClient(resolved);
    const response = await client.createMessage({
      systemPrompt: SEGMENT_CLOSURE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: input }],
      tools: [],
      reasoning: { mode: "off" },
      requestVisible: false,
      maxTokens: 512,
    });
    return parseClosureResponse(response.text ?? "");
  };
}

/** A closed segment as seen by the startup backfill (id + first-turn message id). */
export interface ClosedSegmentDescriptor {
  id: string;
  boundaryBeforeMessageId?: string;
  startedAt: number;
}

export interface PetSegmentClosureService {
  /**
   * Distill and persist the closed segment. Returns the transcript range so the
   * journal can retain its raw-source coordinates, or null when the segment is
   * too short or its transcript window cannot be located.
   */
  close(input: SegmentClosureInput): Promise<SegmentClosureResult | null>;

  /**
   * Startup compensation: close any settled segment (every segment except the
   * active last one) that has no journal entry yet, so a segment whose
   * fire-and-forget closure was interrupted by app exit still gets recorded.
   * `now` stamps the endedAt of segments that never captured one.
   */
  backfill(segments: readonly ClosedSegmentDescriptor[], now: number): Promise<void>;

  /**
   * Read-only原文 for the UI: the pet transcript's ordered messages in a
   * message-index window (a journal entry's `range`). Role + text only — the
   * viewer does not replay the full fold pipeline.
   */
  readSegmentMessages(range: {
    start: number;
    end: number;
  }): Promise<Array<{ role: "user" | "assistant"; text: string }>>;
}

/** Prepared in the dedicated transcript/history worker before the utility's model request. */
export function petSegmentTranscript(transcriptPath: string, read = defaultReadMessages) {
  return {
    async prepare(input: SegmentClosureInput) {
      const messages = await read(transcriptPath);
      const window = locateClosureWindow(
        messages,
        input.closingBoundaryMessageId,
        input.nextBoundaryMessageId,
      );
      if (!window) return null;
      const count = window.messages.filter((message) => message.text.trim()).length;
      if (count < MIN_CLOSURE_MESSAGES) return null;
      return {
        range: window.range,
        messageCount: count,
        prompt: sanitize(buildClosureInput(window.messages)),
      };
    },
    async read(range: { start: number; end: number }) {
      const messages = await read(transcriptPath);
      const start = Math.max(0, range.start);
      const end = Math.min(messages.length, range.end);
      if (end <= start) return [];
      // Steps that only call tools carry no text; `messageCount` leaves them out too.
      return messages
        .slice(start, end)
        .filter((message) => message.text.trim())
        .map(({ role, text }) => ({ role, text }));
    },
  };
}
export function createPetSegmentClosureService(deps: {
  petSessionId: string;
  sessionsRootDir: string;
  journal: Pick<PetJournalStore, "record"> & {
    load?(): Promise<void>;
    recordedSegmentIds(): Set<string> | Promise<Set<string>>;
  };
  memory: Pick<PetMemoryStore, "remember">;
  /** Whether auto-extraction is enabled; when false, journal + memory are skipped. */
  autoExtractEnabled: () => boolean;
  cwd?: string;
  transcript?: ReturnType<typeof petSegmentTranscript>;
  /** Injectable transcript reader (defaults to reading the pet transcript file). */
  readMessages?: (transcriptPath: string) => Promise<ClosureMessage[]>;
  /** Injectable aux call (defaults to a real one-shot aux client). */
  generate?: (input: string) => Promise<ClosureExtraction | null>;
}): PetSegmentClosureService {
  const readMessages = deps.readMessages ?? defaultReadMessages;
  const generate = deps.generate ?? createDefaultGenerate(deps.cwd ?? process.cwd());
  const transcript =
    deps.transcript ??
    petSegmentTranscript(
      join(deps.sessionsRootDir, deps.petSessionId, "transcript.jsonl"),
      readMessages,
    );

  return {
    async close(input) {
      let window: Awaited<ReturnType<typeof transcript.prepare>>;
      try {
        window = await transcript.prepare(input);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
          dlog("main", "pet.closure.read.failed", { error: String(error) });
        return null;
      }
      if (!window) return null;
      // Extraction (journal + memory) is gated by the preference; context
      // archival is not — the caller still archives the returned range so a
      // disabled toggle cannot let the model context grow without bound.
      if (deps.autoExtractEnabled()) {
        const promptInput = window.prompt;
        let extraction: ClosureExtraction | null = null;
        try {
          extraction = await withDesktopSessionModelTrace(
            deps.sessionsRootDir,
            deps.petSessionId,
            "aux_summary",
            () => generate(promptInput),
          );
        } catch (error) {
          dlog("main", "pet.closure.generate.failed", { error: String(error) });
        }
        if (extraction && deps.autoExtractEnabled()) {
          try {
            await deps.journal.record({
              segmentId: input.segmentId,
              title: extraction.title,
              summary: extraction.summary,
              startedAt: input.startedAt,
              endedAt: input.endedAt,
              messageCount: window.messageCount,
              range: window.range,
            });
          } catch (error) {
            dlog("main", "pet.closure.journal.failed", { error: String(error) });
          }
          for (const text of extraction.memories) {
            if (!deps.autoExtractEnabled()) break;
            try {
              await deps.memory.remember(text, "auto", { segmentId: input.segmentId });
            } catch (error) {
              // A full user-only library or invalid text is non-fatal: keep the
              // journal entry already written and drop the rejected candidate.
              dlog("main", "pet.closure.memory.failed", { error: String(error) });
            }
          }
        }
      }

      return { range: window.range };
    },

    async backfill(segments, now) {
      // Every segment except the active (last) one has settled. Skip those the
      // journal already recorded; the last segment stays open until its own
      // boundary closes it.
      if (segments.length <= 1) return;
      await deps.journal.load?.().catch(() => undefined);
      const recorded = await deps.journal.recordedSegmentIds();
      const settled = segments.slice(0, -1);
      for (let index = 0; index < settled.length; index += 1) {
        const segment = settled[index]!;
        if (recorded.has(segment.id)) continue;
        const next = segments[index + 1];
        try {
          const result = await this.close({
            segmentId: segment.id,
            ...(segment.boundaryBeforeMessageId
              ? { closingBoundaryMessageId: segment.boundaryBeforeMessageId }
              : {}),
            ...(next?.boundaryBeforeMessageId
              ? { nextBoundaryMessageId: next.boundaryBeforeMessageId }
              : {}),
            startedAt: segment.startedAt,
            endedAt: next?.startedAt ?? now,
          });
          // Backfill does NOT archive: the range may already have been archived
          // in the previous run, and re-archiving a shifted window would corrupt
          // live context. It only recovers the missing journal + memory record.
          void result;
        } catch (error) {
          dlog("main", "pet.closure.backfill.failed", {
            error: String(error),
            segment: segment.id,
          });
        }
      }
    },

    async readSegmentMessages(range) {
      try {
        return await transcript.read(range);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT")
          dlog("main", "pet.closure.read.failed", { error: String(error) });
        return [];
      }
    },
  };
}
