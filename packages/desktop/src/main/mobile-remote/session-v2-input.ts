import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  encodeSessionInputIntent,
  mobileInputAttachmentBatch,
  sessionAccessRevoked,
  sessionV2,
  type MobileSessionReadReply,
  type SessionInput,
  type SessionInputKey,
} from "@cjhyy/code-shell-core/session-v2";
import {
  isMobileImage,
  parseMobileWorkSessionInput,
  type MobileUploadService,
  type MobileSessionInputFields,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { MobileInputAdmission } from "../desktop-host/session-v2-methods.js";
import {
  externalInputImageOnlyMessage,
  type SelectedSessionInput,
  type SessionInputDispatchResult,
} from "./dispatch-session-input.js";

type WorkUploads = Pick<MobileUploadService, "beginForInput" | "retireRejectedInput">;
type PhoneRequest = {
  viewerId: string;
  deviceId: string;
  params: unknown;
  sessionVersion?: 2 | 3;
};

interface PhoneSessionInputCommands {
  lookup(
    deviceId: string,
    key: SessionInputKey & { inputDigest: string },
    lifetime: AbortSignal,
    draft?: SelectedSessionInput["draft"],
  ): Promise<MobileSessionReadReply>;
  reserve(
    deviceId: string,
    input: SessionInput,
    lifetime: AbortSignal,
    draft?: SelectedSessionInput["draft"],
  ): Promise<MobileInputAdmission>;
  reject(
    key: SessionInputKey,
    token: string,
    message: string,
    lifetime: AbortSignal,
  ): Promise<void>;
  capture(
    viewerId: string,
    deviceId: string,
    key: SessionInputKey,
    lifetime: AbortSignal,
  ): Promise<SelectedSessionInput>;
  dispatch(
    command: {
      viewerId: string;
      deviceId: string;
      sessionVersion?: 2 | 3;
      key: SessionInputKey;
      input: MobileSessionInputFields;
    },
    token: string,
    authority: SelectedSessionInput,
  ): Promise<SessionInputDispatchResult>;
}

/** Validate the authenticated work target and the whole batch before allocating tickets. */
export async function preparePhoneInputAttachments(
  deps: Pick<PhoneSessionInputCommands, "capture"> & {
    uploads: WorkUploads;
    imagesOnly(
      viewerId: string,
      sessionId: string,
      modelKey?: string,
      nativeConnectionId?: string,
    ): boolean;
    lookup(
      deviceId: string,
      key: SessionInputKey,
      lifetime: AbortSignal,
      draft?: SelectedSessionInput["draft"],
    ): Promise<MobileSessionReadReply>;
  },
  request: PhoneRequest,
  lifetime: AbortSignal,
): Promise<MobileSessionReadReply> {
  const parsed = mobileInputAttachmentBatch.params.safeParse(request.params);
  if (!parsed.success) return { error: { code: -32602, message: "Invalid work attachment batch" } };
  const { modelKey, nativeConnectionId, uploads, ...key } = parsed.data;
  const { viewerId, deviceId } = request;
  let authority: SelectedSessionInput;
  try {
    authority = await deps.capture(viewerId, deviceId, key, lifetime);
  } catch {
    return { error: { code: sessionAccessRevoked, message: "Session selection is unavailable" } };
  }
  try {
    const prior = await deps.lookup(deviceId, key, lifetime, authority.draft);
    if ("error" in prior) return prior;
    if (
      sessionV2["session-v2/sessions/getInputReceipt"].result.parse(prior.result).status !==
      "missing"
    )
      return { error: { code: -32602, message: "An input already exists for these attachments" } };

    try {
      authority.assertCurrent();
    } catch {
      return { error: { code: sessionAccessRevoked, message: "Session selection is unavailable" } };
    }
    if (
      deps.imagesOnly(viewerId, key.sessionId, modelKey, nativeConnectionId) &&
      uploads.some(({ mime }) => !isMobileImage(mime))
    )
      return { error: { code: -32602, message: externalInputImageOnlyMessage } };
    const tickets = deps.uploads.beginForInput(deviceId, { ...key, viewerId }, uploads);
    return { result: tickets };
  } catch (error) {
    return {
      error: {
        code: -32602,
        message: error instanceof Error ? error.message : "Upload unavailable",
      },
    };
  } finally {
    authority.release();
  }
}

/** Orchestrate the Host receipt boundary for the authenticated connection. */
export async function submitPhoneSessionInput(
  deps: PhoneSessionInputCommands & { uploads?: Pick<WorkUploads, "retireRejectedInput"> },
  request: PhoneRequest,
  lifetime: AbortSignal,
): Promise<MobileSessionReadReply> {
  const parsed = sessionV2["session-v2/sessions/submitInput"].params.safeParse(request.params);
  if (!parsed.success || parsed.data.channel !== "mobile")
    return { error: { code: -32602, message: "Invalid session input" } };
  const submitted = parsed.data;
  const input = parseMobileWorkSessionInput(submitted.input);
  if (!input) return { error: { code: -32602, message: "Invalid session input" } };

  const { hostId, projectId, sessionId, operationId, inputId } = submitted;
  const { viewerId, deviceId } = request;
  const key = { hostId, projectId, sessionId, operationId, inputId };
  const inputDigest = createHash("sha256")
    .update(encodeSessionInputIntent(submitted))
    .digest("hex");
  const lookup = () => deps.lookup(deviceId, { ...key, inputDigest }, lifetime);
  // Recovery is scoped by the Host and the full intent. It can be done from
  // another selected page without admitting another execution.
  const prior = await lookup();
  if ("error" in prior) {
    if (prior.error.code !== sessionAccessRevoked) return prior;
  } else {
    const receipt = sessionV2["session-v2/sessions/getInputReceipt"].result.parse(prior.result);
    if (receipt.status !== "missing") return { result: { receipt } };
  }

  let authority: SelectedSessionInput;
  try {
    authority = await deps.capture(viewerId, deviceId, key, lifetime);
  } catch {
    return { error: { code: sessionAccessRevoked, message: "Session selection is unavailable" } };
  }
  try {
    if ("error" in prior && !authority.draft) return prior;
    try {
      authority.assertCurrent();
    } catch {
      return { error: { code: sessionAccessRevoked, message: "Session selection is unavailable" } };
    }
    const admitted = await deps.reserve(deviceId, submitted, lifetime, authority.draft);
    if (!("token" in admitted)) return admitted;
    // An exception can arrive after a producer has written. The durable
    // receipt remains authoritative unless dispatch proves a rejection.
    const outcome = await deps
      .dispatch(
        { viewerId, deviceId, key, input, sessionVersion: request.sessionVersion },
        admitted.token,
        authority,
      )
      .catch(() => undefined);
    if (outcome?.status === "rejected")
      await deps.reject(key, admitted.token, outcome.message, lifetime);
    let final = await lookup();
    if ("error" in final) return final;
    const parseReceipt = sessionV2["session-v2/sessions/getInputReceipt"].result;
    let confirmed = parseReceipt.parse(final.result);
    // The worker can acknowledge admission while its initial transcript and
    // journal are still being written. Retry the read only for a fresh input.
    if (authority.draft && outcome?.status === "accepted") {
      for (const wait of [25, 75, 150]) {
        if (confirmed.status !== "unknown" || lifetime.aborted) break;
        await delay(wait, undefined, { signal: lifetime });
        final = await lookup();
        if ("error" in final) return final;
        confirmed = parseReceipt.parse(final.result);
      }
    }
    if (outcome?.status === "rejected" && confirmed.status === "rejected" && input.attachments) {
      try {
        authority.assertCurrent();
        await deps.uploads?.retireRejectedInput(deviceId, { ...key, viewerId }, input.attachments);
      } catch {
        // The durable receipt remains authoritative if the selection is retired
        // or an unlink fails. Unlink retry follows ordinary spool expiry.
      }
    }
    return { result: { receipt: confirmed } };
  } finally {
    authority.release();
  }
}
