import { CLAUDE_MAX_IMAGE_FILE_BYTES } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  assertExternalPermissionCeiling,
  buildExternalRuntimeHandoffFromEvents,
  codexNativeApprovalPresentation,
  parseExternalRuntimeProfileChoice,
  persistedProfileChoice,
  profileChoiceKey,
  removeExternalRuntimeBinding,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  assertSafeSessionId,
  markAttachmentsSent,
  MAX_STAGED_IMAGE_BYTES,
  stageImageBytes,
} from "@cjhyy/code-shell-server/storage";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import {
  isExternalApprovalRequestId,
  type ExternalRuntimeApprovals,
} from "../external-runtime-approvals.js";
import type { PetAttachmentStore } from "../pet/pet-delegation-attachments.js";
import type { MimiProfileRules } from "../pet/pet-execution-directory.js";
import type { PetExternalChatHost } from "../pet/pet-external-runtime.js";
import type { ExternalDecisionSource } from "../pet/pet-notice-external-decisions.js";
import {
  hostedExternalGoalNoticeSource,
  type ExternalGoalNoticeSource,
} from "../pet/pet-notice-goal-reconcile.js";
import type { AdmitPetRun } from "../pet/pet-work-delegation-host.js";
import { getSessionEvents } from "../rawTranscript.js";
import { nativeHostRunFields, type AdmitRun } from "../run-admission-client.js";

/** Desktop's services behind the interfaces Mimi's external work and delegation declare. */

export const mimiAttachmentStore: PetAttachmentStore = {
  maxImageBytes: MAX_STAGED_IMAGE_BYTES,
  assertSessionId: assertSafeSessionId,
  stageImage: stageImageBytes,
  markSent: (cwd, sessionId, attachments) => markAttachmentsSent(cwd, sessionId, attachments),
};

export const mimiExternalChatHost: PetExternalChatHost = {
  claudeImageBytes: CLAUDE_MAX_IMAGE_FILE_BYTES,
  stagedImageBytes: MAX_STAGED_IMAGE_BYTES,
  history: (sessionId) => getSessionEvents(sessionId),
  handoff: buildExternalRuntimeHandoffFromEvents,
  removeBinding: (sessionId) => removeExternalRuntimeBinding(sessionId, true),
};

export const mimiProfileRules: MimiProfileRules = {
  parseChoice: parseExternalRuntimeProfileChoice,
  persistedChoice: persistedProfileChoice,
  choiceKey: profileChoiceKey,
  assertPermissionCeiling: assertExternalPermissionCeiling,
};

export function mimiRunAdmission(admitRun: AdmitRun): AdmitPetRun {
  return async (request) => {
    const settings = await admitRun(request);
    const { admission } = settings;
    return {
      ...(admission.creating && { creates: admission.initial ?? {} }),
      runFields: (pinnedModel) => nativeHostRunFields(admission, pinnedModel),
      assertCurrent: () => settings.assertCurrent(),
    };
  };
}

export function mimiExternalApprovals(runtime: {
  approvals(): ExternalRuntimeApprovals | null | undefined;
  subscribe: ExternalRuntimeApprovals["subscribe"];
}): ExternalDecisionSource {
  return {
    approvals: () => runtime.approvals(),
    subscribe: (listener) => runtime.subscribe(listener),
    isExternalRequest: isExternalApprovalRequestId,
    presentCodexApproval: (method, params) => codexNativeApprovalPresentation(method, params),
  };
}

export function mimiExternalGoals(input: {
  call: CallShellBusiness;
  isLive(sessionId: string): boolean;
  isRunning(sessionId: string): boolean;
}): ExternalGoalNoticeSource {
  return hostedExternalGoalNoticeSource({
    recent: (sinceMs) => input.call("goals/recent", { sinceMs }),
    attention: (sessionId) => input.call("goals/attention", { sessionId }),
    isLive: input.isLive,
    isRunning: input.isRunning,
  });
}
