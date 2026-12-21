import { z } from "zod";
import type { InputAttachmentMeta } from "../types.js";

const file = z
  .strictObject({
    attachmentId: z.string().regex(/^att_[0-9a-f]{16}_[0-9a-f-]{36}$/),
    leaf: z
      .string()
      .max(255)
      .regex(/^[0-9a-f]{16}-[^/\\:\x00-\x1f\x7f]+$/u),
    name: z.string().min(1).max(512),
    mime: z
      .string()
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/)
      .max(128),
    size: z
      .number()
      .int()
      .nonnegative()
      .max(20 * 1024 * 1024),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine(
    ({ attachmentId, leaf, sha256 }) =>
      leaf.startsWith(sha256.slice(0, 16) + "-") &&
      attachmentId.startsWith("att_" + sha256.slice(0, 16) + "_"),
  );
const input = z.strictObject({
  text: z.string().max(65536),
  files: z.array(file).max(12),
  unavailable: z.literal(true).optional(),
});
export type HistoryAttachmentInput = z.infer<typeof input>;

export function parseHistoryAttachmentInput(value: unknown): HistoryAttachmentInput | undefined {
  const parsed = input.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export type HistoryAttachmentFile = HistoryAttachmentInput["files"][number];

/** Item ownership requires unambiguous ids. A stored display name cannot be a path. */
export function itemHistoryAttachments(value: unknown): HistoryAttachmentInput | undefined {
  if (value === undefined) return;
  const input = parseHistoryAttachmentInput(value);
  if (!input) return;
  const ids = new Set<string>();
  for (const { attachmentId, name } of input.files) {
    if (ids.has(attachmentId) || name.includes("/") || name.includes("\\")) return;
    ids.add(attachmentId);
  }
  return input;
}

/** Capture uses the staged leaf when there is no original name. Keep it private. */
export function displayHistoryFile(file: HistoryAttachmentFile) {
  const { attachmentId, name, mime, size, width, height } = file;
  return {
    attachmentId,
    name: name.includes(file.leaf) || name.includes(file.sha256) ? "attachment" : name,
    mime,
    size,
    ...(width && height ? { width, height } : {}),
  };
}

/** Only capture the canonical staged copy. Workspace links and directories
 * still use their existing local display and carry no durable byte reference. */
export function historyAttachmentInput(
  attachments: readonly InputAttachmentMeta[] | undefined,
  sessionId: string,
  text: string | undefined,
): HistoryAttachmentInput | undefined {
  if (!attachments?.length) return;
  const prefix = `.code-shell/attachments/${sessionId}/`;
  const files: HistoryAttachmentInput["files"] = [];
  const seen = new Set<string>();
  for (const meta of attachments.slice(0, 12)) {
    const path = meta?.relPath ?? meta?.path;
    if (
      meta?.sessionId !== sessionId ||
      meta.kind === "directory" ||
      typeof path !== "string" ||
      !path.startsWith(prefix) ||
      seen.has(meta.id)
    )
      continue;
    const leaf = path.slice(prefix.length);
    const parsed = file.safeParse({
      attachmentId: meta.id,
      leaf,
      name: (typeof meta.originalName === "string" && meta.originalName
        ? meta.originalName
        : leaf
      ).slice(0, 512),
      mime: meta.mime || "application/octet-stream",
      size: meta.size,
      sha256: meta.sha256,
      ...(meta.width && meta.height && { width: meta.width, height: meta.height }),
    });
    if (!parsed.success) continue;
    seen.add(meta.id);
    files.push(parsed.data);
  }
  return {
    text: (text ?? "").slice(0, 65536),
    files,
    ...(files.length !== attachments.length && { unavailable: true }),
  };
}
