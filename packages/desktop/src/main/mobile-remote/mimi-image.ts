import { historyAttachmentInput } from "@cjhyy/code-shell-core/internal";
import { readSessionAttachment } from "@cjhyy/code-shell-host/session-v2";
import type { MimiChatPage, MimiChatReadInput } from "@cjhyy/code-shell-pet/browser";
import { listRecentAttachments, MAX_STAGED_IMAGE_BYTES } from "@cjhyy/code-shell-server/storage";

export type MimiImages = {
  cwd: () => string;
  thumbnail: (input: {
    bytes: Uint8Array;
    mime: string;
  }) => { bytes: Uint8Array; mime: string } | undefined;
};

export function mimiImageRequest(params: URLSearchParams) {
  const sessionId = params.get("sessionId");
  const seq = Number(params.get("seq"));
  const index = Number(params.get("index"));
  const thumbnail = params.has("variant");
  if (
    !sessionId ||
    sessionId.length > 256 ||
    !Number.isSafeInteger(seq + 1) ||
    seq <= 0 ||
    !params.get("index") ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    (thumbnail && params.get("variant") !== "thumbnail") ||
    params.size !== (thumbnail ? 4 : 3)
  )
    return;
  return { sessionId, seq, index, thumbnail };
}

/** A phone names a row and a slot, never a file. Only a visible owner message
 * can refer to a sent, verified copy in the active Mimi Session. */
export async function readMimiImage(
  ref: NonNullable<ReturnType<typeof mimiImageRequest>>,
  images: MimiImages,
  chatLog: (input: MimiChatReadInput) => Promise<MimiChatPage>,
  signal: AbortSignal,
) {
  const { sessionId, seq, index } = ref;
  const page = await chatLog({ beforeSeq: seq + 1, limit: 1 });
  if (page.petSessionId !== sessionId) return;
  const row = page.entries.find((entry) => entry.seq === seq);
  if (!row || row.kind !== "text" || row.who !== "you" || ("hidden" in row && row.hidden)) return;
  const image = row.attachments?.[index];
  if (image?.kind !== "image" || !image.path) return;
  signal.throwIfAborted();
  const cwd = images.cwd();
  const sent = await listRecentAttachments({ cwd, sessionId, matchFile: image.path });
  const stored = sent.find((meta) => meta.kind === "image" && meta.absPath === image.path);
  if (
    !stored ||
    stored.size > MAX_STAGED_IMAGE_BYTES ||
    !/^image\/(png|jpeg|webp|gif)$/.test(stored.mime ?? "")
  )
    return;
  const file = historyAttachmentInput([stored], sessionId, undefined)?.files[0];
  if (!file) return;
  const result = await readSessionAttachment(cwd, sessionId, file, signal);
  if (result.status !== "ok") return;
  if (!ref.thumbnail) return result;
  const preview = images.thumbnail(result);
  if (preview?.mime === "image/png" && preview.bytes.byteLength <= 256 * 1024) return preview;
}
