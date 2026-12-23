import { createHash } from "node:crypto";
import {
  encodeSessionInputIntent,
  mobileInputAttachmentBatch,
  sessionAccessRevoked,
  sessionV3,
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
import { submitSessionInput } from "@cjhyy/code-shell-host/session-v2";
import type { MobileInputAdmission } from "../desktop-host/session-v2-methods.js";
import {
  externalInputImageOnlyMessage,
  type SelectedSessionInput,
  type SessionInputDispatchResult,
} from "./dispatch-session-input.js";

type WorkUploads = Pick<MobileUploadService, "beginForInput" | "retireRejectedInput">;
/** Bounds the Host-only bookkeeping that outlives a phone connection. */
const HOST_SETTLE_MS = 10_000;
type PhoneRequest = {
  viewerId: string;
  deviceId: string;
  params: unknown;
  sessionVersion?: 3;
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
  renew?(token: string, lifetime: AbortSignal): Promise<boolean>;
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
      sessionVersion?: 3;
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
      sessionV3["session-v2/sessions/getInputReceipt"].result.parse(prior.result).status !==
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
  const parsed = sessionV3["session-v2/sessions/submitInput"].params.safeParse(request.params);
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
  const lookup = (signal = lifetime) => deps.lookup(deviceId, { ...key, inputDigest }, signal);
  // Once an input is reserved its outcome belongs to the Host. A phone that
  // disconnects meanwhile must still find the recorded answer when it returns.
  const settle = async <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (!lifetime.aborted)
      try {
        return await work(lifetime);
      } catch (error) {
        if (!lifetime.aborted) throw error;
      }
    return work(AbortSignal.timeout(HOST_SETTLE_MS));
  };
  // Recovery is scoped by the Host and the full intent. It can be done from
  // another selected page without admitting another execution.
  const prior = await lookup();
  if ("error" in prior) {
    if (prior.error.code !== sessionAccessRevoked) return prior;
  } else {
    const receipt = sessionV3["session-v2/sessions/getInputReceipt"].result.parse(prior.result);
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
    let failure: Extract<MobileSessionReadReply, { error: unknown }> | undefined;
    let renewAfterMs: number | undefined;
    const { receipt, fresh } = await submitSessionInput({
      async reserve() {
        const admitted = await deps.reserve(deviceId, submitted, lifetime, authority.draft);
        if ("token" in admitted) {
          renewAfterMs = admitted.renewAfterMs;
          return admitted;
        }
        if ("error" in admitted) failure = admitted;
        return {
          receipt:
            "error" in admitted
              ? { ...key, status: "unknown" }
              : sessionV3["session-v2/sessions/submitInput"].result.parse(admitted.result).receipt,
        };
      },
      async dispatch(token) {
        // Keep the queue slot while preparing the runtime. A late heartbeat
        // cannot recreate a consumed slot or decide the delivery outcome.
        const { renew } = deps;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const schedule = (retry = false) => {
          if (!renew || !renewAfterMs || lifetime.aborted) return;
          timer = setTimeout(async () => {
            if (lifetime.aborted) return;
            try {
              const held = await renew(token, lifetime);
              if (timer && held) schedule();
            } catch {
              // The first heartbeat is due after one third of the lease.
              // Retry a lost reply once, never an explicit refusal or input.
              if (timer && !retry) schedule(true);
            }
          }, renewAfterMs);
          timer.unref?.();
        };
        schedule();
        try {
          const outcome = await deps.dispatch(
            { viewerId, deviceId, key, input, sessionVersion: request.sessionVersion },
            token,
            authority,
          );
          return outcome.status === "no_reply" ? { status: "unknown" } : outcome;
        } finally {
          clearTimeout(timer);
          timer = undefined;
        }
      },
      reject: (token, message) =>
        settle((signal) => deps.reject(key, token, message, signal)),
      async receipt() {
        const reply = await settle(lookup);
        if ("error" in reply) {
          failure = reply;
          return { ...key, status: "unknown" };
        }
        failure = undefined;
        return sessionV3["session-v2/sessions/getInputReceipt"].result.parse(reply.result);
      },
    });
    if (failure) return failure;
    if (fresh && receipt.status === "rejected" && input.attachments) {
      try {
        authority.assertCurrent();
        await deps.uploads?.retireRejectedInput(deviceId, { ...key, viewerId }, input.attachments);
      } catch {
        // The durable receipt remains authoritative if the selection is retired
        // or an unlink fails. Unlink retry follows ordinary spool expiry.
      }
    }
    return { result: { receipt } };
  } finally {
    authority.release();
  }
}
