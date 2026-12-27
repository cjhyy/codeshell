import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { transcriptUserDisplay } from "@cjhyy/code-shell-web/transcript-replay";
import { StringDecoder } from "node:string_decoder";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import type {
  DispatchMobileChatTurnResult,
  MobileSessionInputFields,
  PermissionMode,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import { assertDesktopSessionId } from "../session-validation.js";

type Send = MobileSessionInputFields & { clientMessageId?: string };
type Authority = Awaited<ReturnType<MobileExternalRuntimeCommands["authorizeNative"]>>;
type Entry = { fingerprint: string; stamp: string; result?: DispatchMobileChatTurnResult };

/** Read only. A durable ID without this Host's exact intent cannot authorize a new submission. */
export function hasPersistedMobileInput(sessionId: string, clientMessageId: string): boolean {
  return inspectPersistedMobileInput(sessionsRoot(), sessionId, clientMessageId).found;
}

export function mobileInputContentStamp(
  text: string,
  attachments: ReadonlyArray<{ size: number; mime?: string }>,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([text.trim(), attachments.map((item) => [item.size, item.mime ?? null])]),
    )
    .digest("hex");
}

export function inspectPersistedMobileInput(
  root: string,
  sessionId: string,
  clientMessageId: string,
  proof?: { runId: string; sentAt: number; contentStamp: string },
) {
  assertDesktopSessionId(sessionId);
  const directory = join(root, sessionId);
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink())
    throw Error("Session history is unavailable");
  const path = join(directory, "transcript.jsonl");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024)
      throw new Error("无法核对已接受的输入，请先重新载入会话。");
    let found = false;
    let runRecorded = false;
    // Core replays without damaged lines, so none of them holds an accepted input.
    // A caller that must prove an input never arrived still needs an intact record.
    let damaged = false;
    const consume = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        // Counted below, like a line that holds something else.
      }
      if (
        !event ||
        typeof event !== "object" ||
        typeof event.type !== "string" ||
        !event.data ||
        (proof &&
          (typeof event.id !== "string" ||
            !Number.isFinite(event.timestamp) ||
            typeof event.data !== "object" ||
            Array.isArray(event.data)))
      ) {
        damaged = true;
        return;
      }
      if (event.type !== "message" || event.data.role !== "user") return;
      if (proof && event.id === proof.runId) runRecorded = true;
      if (event.data.clientMessageId !== clientMessageId) return;
      if (proof) {
        const display = transcriptUserDisplay(event.data);
        if (
          found ||
          event.timestamp < proof.sentAt ||
          event.data.injected ||
          (event.data.authority !== undefined && event.data.authority !== "user") ||
          mobileInputContentStamp(display.text, display.attachments) !== proof.contentStamp
        )
          throw Error("Conflicting input receipt");
      }
      found = true;
    };
    const chunk = Buffer.alloc(64 * 1024),
      decoder = new StringDecoder("utf8");
    let pending = "",
      offset = 0;
    while (offset < stat.size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
      if (!count) throw new Error("incomplete transcript");
      offset += count;
      pending += decoder.write(chunk.subarray(0, count));
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        consume(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
      if (pending.length > 16 * 1024 * 1024) throw new Error("oversized transcript record");
    }
    consume(pending + decoder.end());
    for (const after of [fstatSync(fd), lstatSync(path)])
      if (
        !after.isFile() ||
        after.isSymbolicLink() ||
        after.nlink !== 1 ||
        after.dev !== stat.dev ||
        after.ino !== stat.ino ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs
      )
        throw new Error("transcript changed");
    return { found, runRecorded, damaged };
  } catch {
    throw new Error("无法核对已接受的输入，请先重新载入会话。");
  } finally {
    closeSync(fd);
  }
}

/** Host-lifetime exact-intent receipts. Core's durable ID remains the restart boundary. */
export class MobileNativeSubmissions {
  private readonly entries = new Map<string, Entry>();
  private readonly admitting = new Map<string, { key: string; id: string; entry: Entry }>();
  constructor(
    private readonly commands: Pick<MobileExternalRuntimeCommands, "authorizeNative">,
    private readonly persisted: typeof hasPersistedMobileInput = hasPersistedMobileInput,
  ) {}
  releaseReconciled(sessionId: string, inputId: string) {
    const key = JSON.stringify([sessionId, inputId]);
    const entry = this.entries.get(key);
    if (!entry?.result || entry.result.ok || !entry.result.uncertain) return;
    this.entries.delete(key);
    if (this.admitting.get(sessionId)?.entry === entry) this.admitting.delete(sessionId);
  }
  has(sessionId: string, inputId?: string) {
    return !!inputId?.trim() && this.entries.has(JSON.stringify([sessionId, inputId.trim()]));
  }

  async begin(
    viewer: string | undefined,
    device: string | undefined,
    sessionId: string,
    event: Send,
    permission: PermissionMode,
  ) {
    const authority = await this.commands.authorizeNative(viewer, device, sessionId);
    const id = event.clientMessageId?.trim();
    if (!id) throw new Error("请选择会话并使用新的输入标识重新发送。");
    const key = JSON.stringify([sessionId, id]);
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          event.text.trim(),
          event.attachments ?? [],
          event.modelKey ?? null,
          event.nativeConnectionId ?? null,
          event.modelTraceSource ?? null,
          permission,
        ]),
      )
      .digest("hex");
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error("同一输入的内容或模型选择已改变，请核对草稿后作为新消息发送。");
      if (existing.stamp !== authority.stamp)
        throw new Error("该输入已提交，请重新载入会话核对结果，不要重复发送。");
      authority.assertCurrent();
      return {
        authority,
        cached: existing.result ?? {
          ok: false as const,
          uncertain: true as const,
          clientMessageId: id,
          message: "该输入正在确认中，请重新载入会话核对结果。",
        },
      };
    }
    if (!authority.fresh && this.persisted(sessionId, id))
      throw new Error(
        "该输入已被接受，请重新载入会话核对结果；原模型选择无法重新确认，不会重复发送。",
      );
    authority.assertCurrent();
    if (this.entries.size >= 1024) {
      const completed = [...this.entries].find(([, item]) => item.result?.ok);
      if (completed) this.entries.delete(completed[0]);
      else throw new Error("仍有过多输入等待确认，请先重新载入会话核对结果。");
    }
    const active = this.admitting.get(sessionId);
    if (active) {
      if (
        active.entry.result &&
        !active.entry.result.ok &&
        active.entry.result.uncertain &&
        !authority.fresh &&
        this.persisted(sessionId, active.id)
      )
        this.admitting.delete(sessionId);
      else throw new Error("会话正在确认另一条模型输入，请先重新载入会话核对结果。");
    }
    authority.assertCurrent();
    const entry: Entry = { fingerprint, stamp: authority.stamp };
    this.admitting.set(sessionId, { key, id, entry });
    const release = () => {
      if (this.admitting.get(sessionId)?.entry === entry) this.admitting.delete(sessionId);
    };
    this.entries.set(key, entry); // No await between lookup and reservation.
    return {
      authority,
      settle: (result: DispatchMobileChatTurnResult, acceptedStamp?: string) => {
        if (result.ok || !result.uncertain) release();
        if (!result.ok && !result.uncertain) this.entries.delete(key);
        else {
          entry.result = result;
          entry.stamp = acceptedStamp ?? entry.stamp;
        }
      },
      reject: () => {
        release();
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    };
  }
}

export type MobileNativeSubmissionAuthority = Authority;
