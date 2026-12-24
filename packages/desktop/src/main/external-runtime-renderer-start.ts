import { externalRuntimeSessionInstructions } from "../shared/external-runtime-session-instructions.js";
import { assertWorkspaceProfileName } from "./external-runtime-profile.js";
import { parseExternalRuntimeProfileChoice } from "./external-runtime-profile-choice.js";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { resolveExternalRuntimeStartWorkspace } from "./external-runtime-start-workspace.js";
import { assertDesktopSessionId } from "./session-validation.js";
import {
  MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS,
  MAX_EXTERNAL_RUNTIME_ID_CHARS,
} from "./external-runtime-renderer-commands.js";
import type { ExternalRuntimeControl } from "./external-runtime-control.js";
import type { ReadExternalRuntimeSessionContext } from "./external-runtime-session-context.js";
import type { AdmitRun } from "./run-admission-client.js";

/** External runtimes run plan as a flag and have no auto mode. */
export function externalPermissionMode(mode: unknown) {
  return mode === "default" ||
    mode === "acceptEdits" ||
    mode === "bypassPermissions" ||
    mode === "dontAsk"
    ? mode
    : "default";
}

export async function startExternalRendererSession(
  control: ExternalRuntimeControl | null,
  payload: Record<string, unknown>,
  ownerId: number,
  assertCurrent: () => void,
  readSessionContext: ReadExternalRuntimeSessionContext,
  resolveWorkspace = resolveExternalRuntimeStartWorkspace,
  /** The Host's decision of this Session's permission and model. */
  admitRun?: AdmitRun,
  version: 3 = 3,
  draftToken?: string,
) {
  if (!control) throw Error("External runtime service unavailable");
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
  assertDesktopSessionId(sessionId);
  const requestedKey = typeof payload?.modelKey === "string" ? payload.modelKey : "";
  if (!requestedKey || requestedKey.length > MAX_EXTERNAL_RUNTIME_ID_CHARS) {
    throw new Error("a bounded modelKey is required");
  }
  if (!parseExternalRuntimeModelKey(requestedKey))
    throw new Error(`not an external runtime model: ${requestedKey}`);
  // An explicit three-state choice is never replaced by the catalog's legacy name.
  const profileChoice = parseExternalRuntimeProfileChoice(payload?.profileChoice);

  const initialContext =
    typeof payload?.initialContext === "string" ? payload.initialContext : undefined;
  const developerInstructions =
    typeof payload?.developerInstructions === "string" ? payload.developerInstructions : undefined;
  if (
    (initialContext?.length ?? 0) > MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS ||
    (developerInstructions?.length ?? 0) > MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS
  ) {
    throw new Error("external runtime context is too large");
  }
  assertCurrent();
  const workspace = await resolveWorkspace(sessionId, payload?.cwd);
  assertCurrent();
  // The window's values are a request. With the workspace authorized, the Host
  // decides permission and model before any binding or configuration is built.
  const settings = await admitRun?.({
    sessionId,
    version,
    requested: {
      permission: payload?.planMode === true ? "plan" : payload?.permissionMode,
      effort: payload?.effort,
      model: requestedKey,
      planMode: payload?.planMode,
    },
    created: { mainRoot: workspace.mainRoot },
  });
  assertCurrent();
  if (draftToken && !settings?.admission.creating)
    throw new Error("External runtime draft is no longer current");
  const directoryOnly = settings?.admission.registration !== undefined;
  const modelKey =
    settings?.admission.model ??
    (directoryOnly || settings?.admission.modelCleared ? "" : requestedKey);
  const parsed = parseExternalRuntimeModelKey(modelKey);
  // The Session's own model decides the executor; a native choice is not started here.
  if (!parsed) throw new Error("会话当前选择的不是外部运行时模型，请重新打开会话后再发送。");
  const permissionMode = externalPermissionMode(
    settings ? settings.admission.permissionMode : payload?.permissionMode,
  );
  const planMode = settings ? settings.admission.planMode : payload?.planMode === true;
  const context = await readSessionContext(sessionId, workspace.mainRoot);
  const sessionBrief =
    settings?.admission.creating && typeof payload.sessionBrief === "string"
      ? payload.sessionBrief
      : undefined;
  const instructions = [
    externalRuntimeSessionInstructions(sessionId, sessionBrief),
    context.developerInstructions,
    developerInstructions,
  ]
    .filter(Boolean)
    .join("\n\n");
  if (instructions.length > MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS)
    throw new Error("external runtime context is too large");
  assertCurrent();
  const started = await control.ensure({
    creation: {
      origin: "desktop",
      ...(draftToken && { draftToken }),
      ...(sessionBrief && { sessionBrief }),
      settings: settings?.admission.initial ?? {},
    },
    kind: parsed.kind,
    ...(parsed.runtimeId ? { runtimeId: parsed.runtimeId } : {}),
    sessionId,
    cwd: workspace.cwd,
    mainRoot: workspace.mainRoot,
    authorize: async () => {
      assertCurrent();
      await workspace.assertStartAuthority();
      // Identity, archive, mount and the settings themselves, again at the real start.
      await settings?.assertCurrent();
      assertCurrent();
    },
    modelKey,
    permissionMode,
    planMode,
    hasGoal: payload?.hasGoal === true,
    ...(initialContext ? { initialContext } : {}),
    ...(instructions ? { developerInstructions: instructions } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(profileChoice
      ? { profileChoice }
      : {
          workspaceProfile:
            assertWorkspaceProfileName(payload?.workspaceProfile) ?? context.workspaceProfile,
        }),
    ownerWebContentsId: ownerId,
  });
  return {
    kind: started.kind,
    runtimeSessionId: started.runtimeSessionId ?? null,
    tools: started.tools,
    ...(started.submissionTarget ? { submissionTarget: started.submissionTarget } : {}),
    ...(started.profileSwitch ? { profileSwitch: started.profileSwitch } : {}),
  };
}
