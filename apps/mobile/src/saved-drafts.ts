import { hostStorageKey } from "./host-target";
import { MobileMessageDraft, type SavedMessage } from "./message-draft";

/**
 * The text of drafts and of unconfirmed messages, kept on this phone so that an
 * app restart does not lose it. One item per computer address and paired
 * device; inside it one entry per conversation. Never attachments, tokens or
 * anything the computer sent. Nothing here sends a message.
 */
const FAMILY = "messageDrafts.";
const VERSION = 1;
const MAX_DRAFTS = 50;
/** Below the row size Android can read back, also when every character takes three bytes. */
export const SAVED_DRAFT_CHARS = 128 * 1024;
export const SAVED_DRAFT_AGE = 30 * 24 * 60 * 60 * 1000;
const WRITE_DELAY = 500;

export interface DraftStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}
export type SavedDraft = { key: string; at: number; messages: SavedMessage[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown, ...names: string[]) =>
  isRecord(value) && names.every((name) => typeof value[name] === "string");

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const keyKind = (key: string) => {
  const parts = parse(key);
  return Array.isArray(parts) && parts[0] === "room" ? "room" : "session";
};

/** The [Host, device] pair a RemoteScreen draft key belongs to. */
function keyAuthority(key: string): string | undefined {
  const parts = parse(key);
  if (!Array.isArray(parts)) return;
  if (parts[0] === "pending-work") return parts[1];
  if (parts[0] !== "room") return parts[0];
  // A room names the environment before the same pair.
  const owner = typeof parts[1] === "string" ? parse(parts[1]) : undefined;
  return Array.isArray(owner) ? JSON.stringify(owner.slice(1)) : undefined;
}

function isMessage(value: unknown): value is SavedMessage {
  if (!isRecord(value) || typeof value.text !== "string") return false;
  const { state, id, files, goalInput, command, model } = value;
  return (
    ["draft", "sent", "rejected", "missing", "unproven"].includes(state as string) &&
    (typeof id === "string" ? id.length > 0 : id === undefined && state === "draft") &&
    (value.roomThread === undefined || typeof value.roomThread === "string") &&
    (files === undefined || (Number.isSafeInteger(files) && (files as number) > 0)) &&
    (goalInput === undefined || strings(goalInput, "action", "revision")) &&
    (command === undefined || strings(command, "name", "revision")) &&
    (model === undefined ||
      (strings(model, "id", "label") && isRecord(model) && model.kind === "turn"))
  );
}

/** Readable entries of this identity, and whether anything else was in the text. */
function decode(text: string, authority: string): { drafts: SavedDraft[]; clean: boolean } {
  const file = parse(text);
  if (!isRecord(file) || file.v !== VERSION || !Array.isArray(file.drafts))
    return { drafts: [], clean: false };
  const drafts = file.drafts.filter(
    (entry): entry is SavedDraft =>
      isRecord(entry) &&
      typeof entry.key === "string" &&
      keyAuthority(entry.key) === authority &&
      Number.isFinite(entry.at) &&
      Array.isArray(entry.messages) &&
      entry.messages.every(isMessage),
  );
  return { drafts, clean: drafts.length === file.drafts.length };
}

/** Newest first, as many as fit. */
function encode(drafts: readonly SavedDraft[]): string | null {
  const kept: string[] = [];
  let at = 0;
  let size = 64;
  for (const draft of [...drafts].sort((a, b) => b.at - a.at)) {
    const entry = JSON.stringify(draft);
    if (kept.length >= MAX_DRAFTS) break;
    if (size + entry.length + 1 > SAVED_DRAFT_CHARS) continue;
    size += entry.length + 1;
    at = Math.max(at, draft.at);
    kept.push(entry);
  }
  return kept.length ? `{"v":${VERSION},"at":${at},"drafts":[${kept.join(",")}]}` : null;
}

/** What one connected identity reads once and then writes. Ended by any clearing. */
export interface DraftSlot {
  readonly loaded: Promise<SavedDraft[]>;
  write(drafts: readonly SavedDraft[]): Promise<Set<string>>;
}

export class SavedDrafts {
  /** Reads, writes and clearings run one after another. */
  private work: Promise<unknown> = Promise.resolve();
  private readonly live = new Map<object, string>();

  constructor(
    private readonly storage: DraftStorage,
    readonly now: () => number = Date.now,
  ) {}

  open(origin: string, authority: string): DraftSlot {
    const key = hostStorageKey(origin, FAMILY + authority);
    const token = {};
    this.live.set(token, origin);
    let writable = false;
    let written: string | null = null;
    const loaded = this.run(async () => {
      await this.sweep(origin, key).catch(() => undefined);
      const text = await this.storage.getItem(key);
      const { drafts, clean } =
        text === null ? { drafts: [], clean: true } : decode(text, authority);
      if (text !== null && !clean)
        await this.storage.setItem(
          key + ".unreadable",
          JSON.stringify({ at: this.now(), raw: text }),
        );
      written = text;
      writable = true;
      return drafts.filter((draft) => this.now() - draft.at <= SAVED_DRAFT_AGE);
    }).catch(() => []); // Unread text stays as it is: this run does not write over it.
    return {
      loaded,
      write: (drafts) => {
        const text = encode(drafts);
        return this.run(async () => {
          // Checked when the write runs: a sign-out may have come first.
          if (!writable || !this.live.has(token)) return new Set<string>();
          if (text !== written) {
            if (text === null) await this.storage.removeItem(key);
            else await this.storage.setItem(key, text);
            written = text;
          }
          return new Set(
            text && this.live.has(token) ? decode(text, authority).drafts.map((d) => d.key) : [],
          );
        }).catch(() => {
          console.warn("[codeshell] message drafts could not be saved");
          return new Set<string>();
        });
      },
    };
  }

  /** This computer was forgotten, or its access ended. */
  forget(origin: string): Promise<void> {
    return this.clear(hostStorageKey(origin, FAMILY), origin);
  }

  /** Sign-out: every computer. */
  forgetAll(): Promise<void> {
    return this.clear();
  }

  private clear(prefix?: string, origin?: string): Promise<void> {
    for (const [token, owner] of this.live)
      if (origin === undefined || owner === origin) this.live.delete(token);
    return this.run(async () => {
      const keys = (await this.keys()).filter((key) => !prefix || key.startsWith(prefix));
      await Promise.all(keys.map((key) => this.storage.removeItem(key)));
    });
  }

  private async keys() {
    return (await this.storage.getAllKeys()).filter((key) =>
      new RegExp("^v2_[^.]*\\." + FAMILY.replace(".", "\\.")).test(key),
    );
  }

  /**
   * An address has one identity at a time. Another one here means that the
   * earlier pairing or authorization ended, so nobody can read its text again.
   */
  private async sweep(origin: string, own: string): Promise<void> {
    for (const key of await this.keys()) {
      if (key === own) continue;
      const replaced =
        key.startsWith(hostStorageKey(origin, FAMILY)) && key !== own + ".unreadable";
      const file = replaced ? undefined : parse((await this.storage.getItem(key)) ?? "");
      const old = isRecord(file) && this.now() - Number(file.at) > SAVED_DRAFT_AGE;
      if (replaced || old) await this.storage.removeItem(key);
    }
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.work.then(task);
    this.work = result.catch(() => undefined);
    return result;
  }
}

/** Keeps one screen's drafts and their saved copy together. */
export class DraftKeeper {
  /** The identity being shown, and its slot once the saved text is in. */
  private opening?: DraftSlot;
  private slot?: DraftSlot;
  private authority?: string;
  private timer?: ReturnType<typeof setTimeout>;
  /** The messages that left, each with its conversation, as last written. */
  private left = "";
  private stamps = new Map<string, { at: number; json: string }>();

  constructor(
    private readonly store: SavedDrafts,
    private readonly drafts: Map<string, MobileMessageDraft>,
    private readonly refresh: () => void,
  ) {}

  /** Call for a proven identity only. The result ends it, after a last write. */
  open(origin: string, authority: string): () => void {
    const slot = this.store.open(origin, authority);
    void slot.loaded.then((saved) => {
      if (this.opening !== slot) return;
      for (const { key, at, messages } of saved) {
        const json = JSON.stringify(messages);
        // Written by this run: the same identity is back, and its drafts are still here.
        const held = this.stamps.get(key)?.json === json;
        this.stamps.set(key, { at, json });
        if (held) continue;
        let draft = this.drafts.get(key);
        if (!draft) {
          draft = new MobileMessageDraft(key.startsWith('["pending-work"') ? key : undefined);
          this.drafts.set(key, draft);
        }
        draft.load(messages, keyKind(key));
      }
      this.slot = slot;
      this.flush();
      if (saved.length) this.refresh();
    });
    this.authority = authority;
    this.opening = slot;
    return () => {
      this.flush();
      this.slot = this.opening = this.authority = undefined;
      this.left = "";
    };
  }

  /** Typing waits for a pause. A message that leaves or is settled is written at once. */
  changed(): void {
    for (const draft of this.drafts.values()) draft.storageStatus = "saving";
    if (!this.slot) return;
    if (this.sent(this.collect()) !== this.left) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), WRITE_DELAY);
  }

  async persist(draft: MobileMessageDraft) {
    const slot = this.opening;
    if (!slot) return false;
    await slot.loaded;
    if (slot !== this.slot) return false;
    return this.flush(draft);
  }
  async flush(required?: MobileMessageDraft): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const slot = this.slot;
    if (!slot) return false;
    const saved = this.collect();
    this.left = this.sent(saved);
    const writing = [...this.drafts]
      .filter(([key]) => keyAuthority(key) === this.authority)
      .map(([key, d]) => ({
        draft: d,
        key: d.home && d.unused ? d.home : key,
        json: JSON.stringify(d.save()),
      }));
    const written = await slot.write(
      [...saved].map(([key, messages]) => {
        const json = JSON.stringify(messages);
        let stamp = this.stamps.get(key);
        if (stamp?.json !== json) this.stamps.set(key, (stamp = { at: this.store.now(), json }));
        return { key, at: stamp!.at, messages };
      }),
    );
    if (this.slot !== slot) return false;
    let changed = false,
      ok = false;
    for (const row of writing) {
      if (row.json !== JSON.stringify(row.draft.save())) continue;
      const status = row.json === "[]" || written.has(row.key) ? "saved" : "failed";
      if (row.draft.storageStatus !== status) {
        row.draft.storageStatus = status;
        changed = true;
      }
      if (row.draft === required && status === "saved" && row.json !== "[]") ok = true;
    }
    if (changed) this.refresh();
    return ok;
  }

  private sent(saved: Map<string, SavedMessage[]>): string {
    return JSON.stringify(
      [...saved].flatMap(([key, messages]) =>
        messages.flatMap(({ state, id }) => (state === "sent" ? [[key, id]] : [])),
      ),
    );
  }

  private collect(): Map<string, SavedMessage[]> {
    const saved = new Map<string, SavedMessage[]>();
    // The newest first: two drafts for a new conversation in one project share its key.
    for (const [key, draft] of [...this.drafts].reverse()) {
      if (keyAuthority(key) !== this.authority) continue;
      const messages = draft.save();
      if (!messages.length) continue;
      // The computer does not know an unused Session after a restart. What was
      // written there belongs to the next new conversation in the same place.
      const target = draft.home && draft.unused ? draft.home : key;
      saved.set(target, [...(saved.get(target) ?? []), ...messages]);
    }
    return saved;
  }
}
