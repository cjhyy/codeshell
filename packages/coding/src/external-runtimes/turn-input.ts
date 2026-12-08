/** Transport-neutral user input for Codex / Claude Code runtimes. */
export interface ExternalRuntimeAttachment {
  path: string;
  /** Deliver pixels only. The Host supplies the durable reference separately. */
  imageContentOnly?: true;
  kind?: "image" | "file" | "directory";
  mime?: string;
  detail?: "low" | "standard" | "high";
}

export interface ExternalRuntimeTurnInput {
  text: string;
  /** Optional shorter text persisted/rendered for this turn; `text` still reaches the runtime. */
  displayText?: string;
  clientMessageId?: string;
  attachments?: readonly ExternalRuntimeAttachment[];
  /** Host-injected continuation (for example, a background-job completion). */
  injected?: boolean;
}

export function isImageAttachment(attachment: ExternalRuntimeAttachment): boolean {
  return attachment.kind === "image" || !!attachment.mime?.toLowerCase().startsWith("image/");
}

export function textWithAttachmentReferences(input: ExternalRuntimeTurnInput): string {
  const references = (input.attachments ?? [])
    .filter((attachment) => attachment.path.trim() && !attachment.imageContentOnly)
    .map((attachment) => `- ${attachment.kind ?? "file"}: ${attachment.path}`);
  if (references.length === 0) return input.text;
  return [
    input.text,
    "",
    "<codeshell_attachments>",
    "The user explicitly attached these local paths. Inspect them when relevant:",
    ...references,
    "</codeshell_attachments>",
  ].join("\n");
}
