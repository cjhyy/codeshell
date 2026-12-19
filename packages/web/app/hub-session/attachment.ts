import { apiUrl } from "../api-context.js";

export const sessionAttachmentPath = "/api/v1/session-attachments/content";

export interface HubAttachmentAddress {
  hostId: string;
  sessionId: string;
  turnId: string;
  itemId: string;
  attachmentId: string;
}

/** The five item fields only; the project prefix routes it, never a cwd or path. */
export function sessionAttachmentUrl(
  address: HubAttachmentAddress,
  projectId: string | null,
): string | undefined {
  const { hostId, sessionId, turnId, itemId, attachmentId } = address;
  if (![hostId, sessionId, turnId, itemId, attachmentId].every((v) => v)) return undefined;
  const query = new URLSearchParams({ hostId, sessionId, turnId, itemId, attachmentId });
  return apiUrl(`${sessionAttachmentPath}?${query}`, "", projectId);
}

export class HubAttachmentError extends Error {
  constructor(readonly status: number) {
    super(`attachment ${status}`);
  }
}

/** Read the bytes on demand. Nothing is fetched until the reader asks. */
export async function readSessionAttachment(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new HubAttachmentError(response.status);
  return response.blob();
}

export function saveAttachment(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.rel = "noopener";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 0);
  }
}
