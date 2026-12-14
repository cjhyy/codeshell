import {
  parseSessionReference,
  sessionReference,
  sessionSelectorId,
  type LatestAssistantText,
  type SessionDirectoryDescription,
  type SessionDirectoryReader,
} from "@cjhyy/code-shell-pet/disclosure";
import { MAX_RUNTIME_CONTEXT_LENGTH, serializePetWorldJson } from "@cjhyy/code-shell-pet/protocol";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import {
  MAX_MIMI_SESSION_REFERENCES,
  mimiSessionReferenceKey,
  type MimiReferenceStatus,
  type MimiSessionReference,
  type MimiSessionSelection,
} from "../../shared/mimi-session-references.js";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid Mimi session reference");
  return value as Record<string, unknown>;
}

export function parseMimiSessionSelection(value: unknown): MimiSessionSelection {
  const { petSessionId, references, ...extras } = record(value);
  if (
    Object.keys(extras).length ||
    !isDesktopSessionId(petSessionId) ||
    !Array.isArray(references) ||
    !references.length ||
    references.length > MAX_MIMI_SESSION_REFERENCES
  )
    throw new Error(`invalid Mimi session selection (maximum ${MAX_MIMI_SESSION_REFERENCES})`);
  const unique = new Map<string, MimiSessionReference>();
  for (const value of references) {
    const { source, sessionId, ...extras } = record(value);
    if (
      Object.keys(extras).length ||
      (source !== "codeshell" && source !== "claude" && source !== "codex") ||
      typeof sessionId !== "string" ||
      (source === "codeshell"
        ? !isDesktopSessionId(sessionId)
        : !/^[A-Za-z0-9_.-]{1,256}$/u.test(sessionId) || sessionId === "." || sessionId === "..")
    )
      throw new Error("invalid Mimi session reference");
    const ref: MimiSessionReference = { source, sessionId };
    unique.set(mimiSessionReferenceKey(ref), ref);
  }
  return { petSessionId, references: [...unique.values()] };
}

// Four rows fit within one quarter of the existing Pet world budget, including
// source/id, JSON framing and escaping. Clip each field at a UTF-8 boundary so
// a long answer cannot crowd out the other rows or an unfinished step.
const MAX_CONTEXT_BYTES = MAX_RUNTIME_CONTEXT_LENGTH / 4;

function excerpt(session: SessionDirectoryDescription) {
  let truncated = !!session.truncated || (session.openSteps?.length ?? 0) > 3;
  const clip = (value: string, maxBytes: number): string => {
    let text = "";
    let remaining = maxBytes;
    for (const char of value) {
      // A legacy char-based excerpt may already end with an unmatched surrogate.
      if (/^\p{Surrogate}$/u.test(char)) {
        truncated = true;
        continue;
      }
      remaining -= Buffer.byteLength(serializePetWorldJson(char)!) - 2;
      if (remaining < 0) {
        truncated = true;
        break;
      }
      text += char;
    }
    return text;
  };
  const text = (value: LatestAssistantText | null, maxBytes: number) => {
    truncated ||= !!value?.truncated;
    return value ? clip(value.text, maxBytes) : null;
  };
  const title = clip(session.title, 112);
  const initialRequest = text(session.initialRequest, 300);
  const latestRequest = text(session.latestRequest, 240);
  const latestResult = text(session.latestResult, 640);
  const openSteps = session.openSteps?.slice(0, 3).map(({ subject }) => clip(subject, 100)) ?? null;
  if (
    ![initialRequest, latestRequest, latestResult, ...(openSteps ?? [])].some((value) =>
      value?.trim(),
    )
  )
    return undefined;
  return {
    availability:
      !initialRequest?.trim() || !latestResult?.trim()
        ? ("partial" as const)
        : ("readable" as const),
    title,
    initialRequest,
    latestRequest,
    latestResult,
    openSteps,
    truncated,
  };
}

export async function readMimiSessionReferences(
  selection: MimiSessionSelection,
  read: SessionDirectoryReader | undefined,
): Promise<{ context: string; status: MimiReferenceStatus }> {
  const sessions = await Promise.all(
    selection.references.map(async ({ source, sessionId }) => {
      const id = sessionReference(source, sessionId, sessionSelectorId(sessionId));
      const unavailable = { id, source, availability: "unavailable" as const };
      if (!read || !parseSessionReference(id)) return unavailable;
      try {
        const reply = await read({ action: "describe", session_id: id }, selection.petSessionId);
        if (
          reply.action === "describe" &&
          reply.session?.source === source &&
          reply.session.sessionId === sessionId &&
          reply.session.availability === "readable"
        ) {
          const content = excerpt(reply.session);
          if (content) return { id, source, ...content };
        }
      } catch {
        // An unavailable or revoked reference never falls back to another ID or previous text.
      }
      return unavailable;
    }),
  );
  const context = serializePetWorldJson({ sessions })!;
  const status = {
    unavailable: sessions.filter((row) => row.availability === "unavailable").length,
    partial: sessions.filter((row) => row.availability === "partial").length,
    truncated: sessions.filter((row) => "truncated" in row && row.truncated).length,
  };
  if (Buffer.byteLength(context) > MAX_CONTEXT_BYTES) {
    // Keep source and status explicit even if a future directory field breaks the row budget.
    return {
      context: serializePetWorldJson({
        sessions: sessions.map(({ id, source, availability }) => ({
          id,
          source,
          availability,
          truncated: true,
        })),
      })!,
      status: { ...status, truncated: sessions.length },
    };
  }
  return { context, status };
}
