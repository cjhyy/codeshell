import { assertWorkspaceProfileName } from "./external-runtime-profile.js";
import { parseExternalRuntimeProfileChoice } from "./external-runtime-profile-choice.js";
import { parseExternalRuntimeModelKey } from "../shared/external-runtime-models.js";
import { resolveExternalRuntimeStartWorkspace } from "./external-runtime-start-workspace.js";
import { assertDesktopSessionId } from "./session-validation.js";
import {
  MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS,
  MAX_EXTERNAL_RUNTIME_ID_CHARS,
} from "./external-runtime-renderer-commands.js";
import type { ExternalRuntimeControl } from "./external-runtime-control.js";
import type { ReadExternalRuntimeSessionContext } from "./external-runtime-session-context.js";

export async function startExternalRendererSession(
  control: ExternalRuntimeControl | null,
  payload: Record<string, unknown>,
  ownerId: number,
  assertCurrent: () => void,
  readSessionContext: ReadExternalRuntimeSessionContext,
  resolveWorkspace = resolveExternalRuntimeStartWorkspace,
) {
  if (!control) throw Error("External runtime service unavailable");
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
  assertDesktopSessionId(sessionId);
  const modelKey = typeof payload?.modelKey === "string" ? payload.modelKey : "";
  if (!modelKey || modelKey.length > MAX_EXTERNAL_RUNTIME_ID_CHARS) {
    throw new Error("a bounded modelKey is required");
  }
  const parsed = parseExternalRuntimeModelKey(modelKey);
  if (!parsed) throw new Error(`not an external runtime model: ${modelKey}`);
  // An explicit three-state choice is never replaced by the catalog's legacy name.
  const profileChoice = parseExternalRuntimeProfileChoice(payload?.profileChoice);
  const permissionMode =
    payload?.permissionMode === "default" ||
    payload?.permissionMode === "acceptEdits" ||
    payload?.permissionMode === "bypassPermissions" ||
    payload?.permissionMode === "dontAsk"
      ? payload.permissionMode
      : "default";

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
  const context = await readSessionContext(sessionId, workspace.mainRoot);
  const instructions = [context.developerInstructions, developerInstructions]
    .filter(Boolean)
    .join("\n\n");
  if (instructions.length > MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS)
    throw new Error("external runtime context is too large");
  assertCurrent();
  const started = await control.ensure({
    creation: {
      origin: "desktop",
      settings: {
        model: modelKey,
        ...(payload.planMode === true
          ? { permission: "plan" }
          : payload.permissionMode === permissionMode && { permission: permissionMode }),
      },
    },
    kind: parsed.kind,
    ...(parsed.runtimeId ? { runtimeId: parsed.runtimeId } : {}),
    sessionId,
    cwd: workspace.cwd,
    mainRoot: workspace.mainRoot,
    authorize: async () => {
      assertCurrent();
      await workspace.assertStartAuthority();
      assertCurrent();
    },
    modelKey,
    permissionMode,
    planMode: payload?.planMode === true,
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
