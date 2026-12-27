import type { PetTopicSegment, PetWorkMemoryEntry } from "../index.js";
import { knownRows, readState, untilLoaded, writeOwnerJsonAtomic } from "./bounded-json-store.js";

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 1_000;
const MAX_SEGMENTS = 50;

interface PersistedWorkMemory {
  version: 1;
  lastInteractionAt: number;
  manualClearPending?: boolean;
  /** Legacy single active segment (pre-boundary-history). Still read on load. */
  activeSegment?: unknown;
  /** Topic-segment boundary history, oldest → newest (the last is active). */
  segments?: unknown[];
  entries: unknown[];
}

/** One message-keyed boundary surfaced to the Mimi chat UI. */
export interface PetSegmentBoundary {
  boundaryBeforeMessageId: string;
  brief?: string;
}

function isEntry(value: unknown): value is PetWorkMemoryEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.segmentId === "string" &&
    typeof record.objective === "string" &&
    (record.outcome === "completed" ||
      record.outcome === "pending-decided" ||
      record.outcome === "failed") &&
    (record.dedupeKey === undefined || typeof record.dedupeKey === "string") &&
    typeof record.at === "number"
  );
}

function isSegment(value: unknown): value is PetTopicSegment {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.startedAt === "number";
}

function storedMemory(value: unknown): Partial<PersistedWorkMemory> | undefined {
  const file = value as Partial<PersistedWorkMemory> | null;
  return Array.isArray(file?.entries) &&
    (file.segments === undefined || Array.isArray(file.segments))
    ? file
    : undefined;
}

/**
 * Durable per-segment work memory for the Mimi main conversation.
 *
 * Stores the distilled work-memory entries (one per closed delegation), the
 * topic-segment boundary history (each keyed by the client message id of the
 * segment's first chat turn), and the last-interaction timestamp used to detect
 * long-idle segment boundaries. Only a missing file starts empty.
 */
export class PetWorkMemoryStore {
  private entriesList: PetWorkMemoryEntry[] = [];
  private segments: PetTopicSegment[] = [];
  private last = 0;
  private clearPending = false;
  /** Rows this build does not understand, written back as they were. */
  private carried: { entries: unknown[]; segments: unknown[] } = { entries: [], segments: [] };
  private writeQueue = Promise.resolve();
  private mutationQueue = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every write waits for this: what is on disk is never replaced unread. */
  readonly load = untilLoaded(async () => {
    const file = await readState(this.filePath, {
      maxBytes: MAX_FILE_BYTES,
      version: 1,
      holds: "Mimi's work memory",
      parse: storedMemory,
    });
    if (!file) return;
    const entries = knownRows(file.entries!, (row) => (isEntry(row) ? row : undefined));
    // Migrate a legacy single active segment into the boundary history.
    const rows = file.segments ?? (file.activeSegment === undefined ? [] : [file.activeSegment]);
    const segments = knownRows(rows, (row) => (isSegment(row) ? row : undefined));
    this.entriesList = entries.known.slice(-MAX_ENTRIES);
    this.segments = segments.known.slice(-MAX_SEGMENTS);
    this.carried = { entries: entries.carried, segments: segments.carried };
    this.clearPending = file.manualClearPending === true;
    if (typeof file.lastInteractionAt === "number") this.last = file.lastInteractionAt;
  });

  entries(): PetWorkMemoryEntry[] {
    return this.entriesList;
  }

  activeSegment(): PetTopicSegment | undefined {
    return this.segments.at(-1);
  }

  /** Full topic-segment history, oldest → newest (the last is active). */
  allSegments(): PetTopicSegment[] {
    return [...this.segments];
  }

  /**
   * Message-keyed topic-segment boundaries surfaced to the Mimi chat UI, oldest
   * → newest. Only segments that captured a chat message id appear here; a
   * legacy/time-only segment (no `boundaryBeforeMessageId`) renders no boundary.
   */
  segmentBoundaries(): PetSegmentBoundary[] {
    return this.segments
      .filter((segment) => typeof segment.boundaryBeforeMessageId === "string")
      .map((segment) => ({
        boundaryBeforeMessageId: segment.boundaryBeforeMessageId!,
        ...(segment.brief ? { brief: segment.brief } : {}),
      }));
  }

  lastInteractionAt(): number {
    return this.last;
  }

  async append(entry: PetWorkMemoryEntry): Promise<void> {
    return this.enqueueMutation(async () => {
      if (
        entry.dedupeKey &&
        this.entriesList.some((existing) => existing.dedupeKey === entry.dedupeKey)
      ) {
        return;
      }
      const previous = this.entriesList;
      this.entriesList = [...this.entriesList, entry].slice(-MAX_ENTRIES);
      try {
        await this.enqueuePersist();
      } catch (error) {
        this.entriesList = previous;
        throw error;
      }
    });
  }

  /**
   * Open a new topic segment, appending it to the boundary history (capped at
   * MAX_SEGMENTS, most recent kept). The newest segment is the active one.
   */
  async openSegment(segment: PetTopicSegment, consumeManualClear = false): Promise<void> {
    return this.enqueueMutation(async () => {
      const previous = this.segments;
      const previousClear = this.clearPending;
      if (consumeManualClear) this.clearPending = false;
      this.segments = [...this.segments, segment].slice(-MAX_SEGMENTS);
      try {
        await this.enqueuePersist();
      } catch (error) {
        this.segments = previous;
        this.clearPending = previousClear;
        throw error;
      }
    });
  }

  manualClearPending(): boolean {
    return this.clearPending;
  }

  async setLastInteractionAt(at: number, manualClear = false): Promise<void> {
    return this.enqueueMutation(async () => {
      const previous = this.last;
      const previousClear = this.clearPending;
      if (manualClear) this.clearPending = true;
      this.last = at;
      try {
        await this.enqueuePersist();
      } catch (error) {
        this.last = previous;
        this.clearPending = previousClear;
        throw error;
      }
    });
  }

  flush(): Promise<void> {
    return Promise.all([this.mutationQueue, this.writeQueue]).then(() => undefined);
  }

  private enqueueMutation(operation: () => Promise<void>): Promise<void> {
    const pending = this.mutationQueue.then(() => this.load()).then(operation);
    this.mutationQueue = pending.catch(() => undefined);
    return pending;
  }

  private enqueuePersist(): Promise<void> {
    const segments = [...this.carried.segments, ...this.segments];
    const snapshot: PersistedWorkMemory = {
      version: 1,
      lastInteractionAt: this.last,
      ...(this.clearPending && { manualClearPending: true }),
      ...(segments.length > 0 ? { segments } : {}),
      entries: [...this.carried.entries, ...this.entriesList],
    };
    const persisted = this.writeQueue.then(() =>
      writeOwnerJsonAtomic(this.filePath, snapshot, MAX_FILE_BYTES),
    );
    this.writeQueue = persisted.catch(() => undefined);
    return persisted;
  }
}
