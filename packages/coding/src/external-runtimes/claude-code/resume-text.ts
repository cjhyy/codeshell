/**
 * Reconcile the root assistant text of one resumed Claude print process.
 *
 * message_start binds the API message ID; raw events use content indexes and
 * the outer CLI UUID identifies a replay of a frame. Claude normally sends a
 * singleton assistant envelope while its block is open. Some streams send
 * the whole content array after the raw message instead.
 *
 * Released text keeps its identity: the message's API id and the block's
 * original index, the same pair the direct stream and a transcript record
 * use. A complete record without an API id is identified by its own uuid; a
 * frame uuid never is, and nothing is invented when neither exists.
 */
import { externalItemSource } from "../shared/item-source.js";

/** Newly verified text of one content block, in release order. */
export interface ClaudeResumePiece {
  text: string;
  itemSource?: ReturnType<typeof externalItemSource>;
}

const MAX_TEXT_CHARS = 4 * 1024 * 1024;
const MAX_FRAGMENTS = 4096;

interface Block {
  text: string;
  emitted: number;
  started: boolean;
  textBlock: boolean;
  closed: boolean;
  complete: boolean;
}

interface Message {
  id?: string;
  /** The uuid of a complete record that carried no API message id. */
  recordId?: string;
  blocks: Map<number, Block>;
  open?: number;
  next: number;
  complete: boolean;
  stopped: boolean;
  unframedEnvelopes: number;
}

function identity(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
}

function blockText(block: unknown): string {
  if (!block || typeof block !== "object") return "";
  const { type, text } = block as Record<string, unknown>;
  return type === "text" && typeof text === "string" ? text : "";
}

export class ClaudeResumeText {
  private readonly seenFrames = new Set<string>();
  private readonly closedMessages = new Set<string>();
  private current?: Message;
  private pending: ClaudeResumePiece[] = [];
  private chars = 0;
  private fragments = 0;
  private lost = false;
  private published = false;

  get hasPublished(): boolean {
    return this.published;
  }

  get incomplete(): boolean {
    return this.lost;
  }

  /** Return false for a replay, which must not reopen a held terminal result. */
  observe(record: Record<string, any>): boolean {
    if (record.type !== "stream_event" && record.type !== "assistant") return true;
    const event = record.event;
    const content = record.type === "assistant" ? record.message?.content : undefined;
    const assistant = Array.isArray(content);
    const start = event?.type === "message_start";
    const id = identity(start ? event.message?.id : record.message?.id);
    const uuid = identity(record.uuid);
    if ((uuid && this.seenFrames.has(uuid)) || (id && this.closedMessages.has(id))) return false;
    if (start && id && id === this.current?.id) return false;
    if (this.lost) return true;
    const delta =
      event?.type === "content_block_delta" &&
      event.delta?.type === "text_delta" &&
      typeof event.delta.text === "string"
        ? event.delta.text
        : "";
    const opening = event?.type === "content_block_start";
    const closing = event?.type === "content_block_stop";
    const stop = event?.type === "message_stop";
    if (!assistant && !start && !opening && !closing && !stop && !delta) return true;

    const initial = opening ? blockText(event.content_block) : "";
    // Charge retained identity/structure as well as text. Never hold the raw
    // provider records or unrelated tool inputs in the resume buffer.
    if (
      ++this.fragments > MAX_FRAGMENTS ||
      (this.chars += initial.length + delta.length) > MAX_TEXT_CHARS
    ) {
      this.lose();
      return true;
    }
    if (uuid) this.seenFrames.add(uuid);

    if (
      (start && this.current && (!id || this.current.id)) ||
      (assistant && id && this.current?.id && this.current.id !== id)
    )
      this.finishMessage();
    if (this.lost) return true;

    const message: Message = (this.current ??= {
      blocks: new Map(),
      next: 0,
      complete: false,
      stopped: false,
      unframedEnvelopes: 0,
    });
    message.id ??= id;
    if (assistant) {
      if (content.length === 1 && message.open !== undefined) {
        this.completeBlock(this.block(message, message.open), content[0]);
      } else if (content.length === 1 && uuid && !message.complete && !message.stopped) {
        // A CLI may deliver standalone block envelopes without raw frames.
        // Their UUIDs distinguish even identical siblings with a shared ID.
        this.completeBlock(this.block(message, message.unframedEnvelopes++), content[0]);
      } else if (!message.complete) {
        // An envelope with the message's content array supplies the original
        // ordering and replaces any incomplete raw text for each index.
        if (content.length > MAX_FRAGMENTS - this.fragments) {
          this.lose();
          return true;
        }
        this.fragments += content.length;
        if (!message.id && uuid && ![...message.blocks.values()].some((block) => block.emitted))
          message.recordId ??= uuid;
        for (const [index, block] of message.blocks) {
          if (index >= content.length) this.completeBlock(block, undefined);
        }
        for (let index = 0; index < content.length && !this.lost; index++) {
          this.completeBlock(this.block(message, index), content[index]);
        }
        message.complete = true;
      }
    } else if (stop) {
      message.open = undefined;
      message.stopped = true;
    } else if (!message.complete && (opening || closing || delta)) {
      const index = event.index;
      const indexed = Number.isSafeInteger(index) && index >= 0;
      // Older streams can deliver plain text deltas without block framing.
      const slot = indexed ? index : (message.open ?? 0);
      const block = this.block(message, slot);
      if (opening) {
        message.open = slot;
        block.started = true;
        block.textBlock = event.content_block?.type === "text";
        block.text += initial;
      } else if (closing) {
        if (message.open === slot) message.open = undefined;
        block.closed = true;
      } else if (!block.complete) {
        block.textBlock = true;
        block.text += delta;
      }
    }
    return true;
  }

  /** Emit each recoverable prefix once. A result can settle unframed legacy deltas. */
  take(final = false, resultText?: string): ClaudeResumePiece[] {
    // A success result can replace a lone, still-private raw fragment. Keep
    // canonical envelopes and earlier model messages in their original order.
    const rawOnly =
      resultText &&
      !this.published &&
      !this.pending.length &&
      this.current &&
      ![...this.current.blocks.values()].some((block) => block.complete && block.text);
    if (final) this.finishMessage();
    else if (this.current) this.drain(this.current, false);
    const pieces = this.pending;
    this.pending = [];
    if (rawOnly && resultText && pieces.length) {
      // The result replaces the raw fragments; it is theirs only if they share one block.
      const keys = new Set(pieces.map((piece) => JSON.stringify(piece.itemSource ?? null)));
      const [first] = pieces;
      this.published = true;
      return [
        {
          text: resultText,
          ...(keys.size === 1 && first!.itemSource ? { itemSource: first!.itemSource } : {}),
        },
      ];
    }
    const merged: ClaudeResumePiece[] = [];
    for (const piece of pieces) {
      const last = merged.at(-1);
      if (last && JSON.stringify(last.itemSource) === JSON.stringify(piece.itemSource))
        last.text += piece.text;
      else merged.push({ ...piece });
    }
    this.published ||= merged.length > 0;
    return merged;
  }

  private block(message: Message, index: number): Block {
    let block = message.blocks.get(index);
    if (!block) {
      block = {
        text: "",
        emitted: 0,
        started: false,
        textBlock: false,
        closed: false,
        complete: false,
      };
      message.blocks.set(index, block);
    }
    return block;
  }

  private completeBlock(block: Block, content: unknown): void {
    const text = blockText(content);
    if (block.complete && block.emitted > 0 && block.text !== text) {
      this.lose();
      return;
    }
    // UUIDs have no sequence number. A gap inside an otherwise well-framed
    // block can only be discovered when the authoritative envelope arrives.
    if (
      (this.chars += Math.max(0, text.length - block.text.length)) > MAX_TEXT_CHARS ||
      (block.emitted > 0 && !text.startsWith(block.text.slice(0, block.emitted)))
    ) {
      this.lose();
      return;
    }
    block.text = text;
    block.complete = true;
  }

  private drain(message: Message, final: boolean): void {
    while (!this.lost) {
      const block = message.blocks.get(message.next);
      if (!block) break;
      if (!final && !block.started && !block.complete) break;
      if (block.text.length > block.emitted) {
        const id = message.id ?? message.recordId;
        this.pending.push({
          text: block.text.slice(block.emitted),
          ...(id ? { itemSource: externalItemSource(id, message.next) } : {}),
        });
        block.emitted = block.text.length;
      }
      // A raw block stop alone cannot prove that all of its text arrived.
      // The normal per-block envelope releases the next block immediately.
      if (!block.complete && !(block.closed && (!block.textBlock || (final && block.text)))) break;
      message.next += 1;
    }
    if (final && [...message.blocks.values()].some((block) => block.emitted < block.text.length)) {
      this.lose();
    }
  }

  private finishMessage(): void {
    if (!this.current) return;
    this.drain(this.current, true);
    if (this.current?.id) this.closedMessages.add(this.current.id);
    this.current = undefined;
  }

  private lose(): void {
    this.lost = true;
    this.current = undefined;
    this.pending = [];
  }
}
