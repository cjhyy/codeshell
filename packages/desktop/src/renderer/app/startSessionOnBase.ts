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

export interface StartOnBaseDeps {
  projectId: string | null;
  bucketSegment: (projectId: string) => string;
  markLocallyCreated: (sessionId: string) => void;
  activate: (bucket: string) => void;
  setModelOverride: (bucket: string, modelKey: string) => void;
  setSessionIndex: (segment: string, index: SessionIndex) => void;
  notify: (label: string) => void;
  showChat: () => void;
}

/** The App's "use directly" handler: one Session, its explicit model, no profile write. */
export function startOnBaseFromApp(
  deps: StartOnBaseDeps,
  choice: { base: { label: string }; modelKey: string },
): string | undefined {
  if (!deps.projectId) return undefined;
  const started = startSessionOnBase({
    projectId: deps.projectId,
    title: choice.base.label,
    modelKey: choice.modelKey,
  });
  deps.markLocallyCreated(started.sessionId);
  deps.activate(started.bucket);
  deps.setModelOverride(started.bucket, choice.modelKey);
  deps.setSessionIndex(deps.bucketSegment(deps.projectId), started.index);
  deps.notify(choice.base.label);
  deps.showChat();
  return started.sessionId;
}
