import { bucketKey, createSession, type SessionIndex } from "../transcripts";
import { noteDesktopModelChoice } from "./useSessionModelReconcile";

/**
 * DK-25 "use directly": the ordinary create path with an explicit Session model
 * and an explicit no-digital-human choice. Nothing is written to the profile
 * library; the chosen base is a user-explicit model for this Session only.
 */
export function startSessionOnBase(input: { projectId: string; title: string; modelKey: string }): {
  bucket: string;
  sessionId: string;
  index: SessionIndex;
} {
  const created = createSession(input.projectId, input.title, {
    activate: true,
    profileChoice: { kind: "none" },
  });
  const bucket = bucketKey(input.projectId, created.sessionId);
  noteDesktopModelChoice(bucket, input.modelKey);
  return { bucket, sessionId: created.sessionId, index: created.index };
}
