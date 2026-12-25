import { formatAttachmentReferences } from "@cjhyy/code-shell-core/extension";

/** Transport-neutral user input for Codex / Claude Code runtimes. */
export interface ExternalRuntimeAttachment {
  path: string;
  /** Deliver pixels only. The Host supplies the durable reference separately. */
  imageContentOnly?: true;
  kind?: "image" | "file" | "directory";
  mime?: string;
  /** Shown to the model beside the path. Untrusted text from the sending device. */
  name?: string;
  size?: number;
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
    .map(({ kind = "file", path, name, size }) => ({ kind, path, name, size }));
  return formatAttachmentReferences(input.text, references);
}
