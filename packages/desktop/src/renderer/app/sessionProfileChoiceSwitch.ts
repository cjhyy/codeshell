import type { SessionIndex, SessionSummary } from "../../shared/session-catalog";
import type { TFunction } from "../i18n/I18nProvider";
import {
  sessionProfileChoice,
  sessionProfileChoiceKey,
  type SessionProfileChoice,
} from "../sessionProfileChoice";

export type SessionProfileChoiceSwitchOutcome =
  | "unchanged"
  | "cancelled"
  | "saved"
  | "superseded"
  | "failed";

export interface SessionProfileChoiceSwitchDeps {
  projectId: string | null;
  session: Pick<SessionSummary, "id" | "engineSessionId" | "profileChoice" | "workspaceProfile">;
  choice: SessionProfileChoice;
  /** Per-Session request generation; only the newest request may roll back or toast. */
  generations: Map<string, number>;
  /** True while the user still looks at this Session (page/session switches make it stale). */
  isCurrent: () => boolean;
  ensureRequirements: (name: string) => Promise<boolean>;
  writeLocal: (
    projectId: string | null,
    sessionId: string,
    choice: SessionProfileChoice | undefined,
  ) => SessionIndex;
  publishIndex: (projectId: string | null, index: SessionIndex) => void;
  persist: (engineSessionId: string, choice: SessionProfileChoice) => Promise<unknown>;
  notify: (message: string, variant?: "error") => void;
  t: TFunction;
  labelFor: (name: string) => string;
}

/**
 * Change ONE Session's three-state choice. The project default is never touched;
 * the previous value (including "no field") is restored on failure, and a
 * response that arrives after a newer request or a page switch stays silent.
 */
export async function switchSessionProfileChoice(
  deps: SessionProfileChoiceSwitchDeps,
): Promise<SessionProfileChoiceSwitchOutcome> {
  const { projectId, session, choice } = deps;
  const previous = sessionProfileChoice(session);
  if (sessionProfileChoiceKey(previous) === sessionProfileChoiceKey(choice)) return "unchanged";
  const generation = (deps.generations.get(session.id) ?? 0) + 1;
  deps.generations.set(session.id, generation);
  const newest = () => deps.generations.get(session.id) === generation;

  if (choice.kind === "profile" && !(await deps.ensureRequirements(choice.name))) {
    return "cancelled";
  }
  if (!newest()) return "superseded";

  deps.publishIndex(projectId, deps.writeLocal(projectId, session.id, choice));
  try {
    await deps.persist(session.engineSessionId ?? session.id, choice);
  } catch (error) {
    if (!newest()) return "superseded";
    deps.publishIndex(projectId, deps.writeLocal(projectId, session.id, previous));
    // A failed save is always visible, even after the user moved on.
    deps.notify(
      deps.t("digitalHumans.sessionBinding.failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
      "error",
    );
    return "failed";
  }
  if (!newest()) return "superseded";
  if (!deps.isCurrent()) return "saved";
  deps.notify(
    choice.kind === "profile"
      ? deps.t("digitalHumans.sessionBinding.switched", { name: deps.labelFor(choice.name) })
      : deps.t(
          choice.kind === "none"
            ? "digitalHumans.sessionBinding.noneSet"
            : "digitalHumans.sessionBinding.inheritSet",
        ),
  );
  return "saved";
}
