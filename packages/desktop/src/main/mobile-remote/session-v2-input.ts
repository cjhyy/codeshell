import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { assertDesktopSessionId } from "../session-validation.js";
import {
  encodeSessionInputIntent,
  mobileInputAttachmentBatch,
  sessionAccessRevoked,
  sessionV3,
  type MobileSessionReadReply,
  type SessionInput,
  type SessionInputKey,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  mobileUploadErrorCode,
  parseMobileWorkSessionInput,
  type MobileUploadService,
  type MobileSessionInputFields,
} from "@cjhyy/code-shell-server/mobile-remote";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { submitSessionInput } from "@cjhyy/code-shell-host/session-v2";
import type { MobileInputAdmission } from "../desktop-host/session-v2-methods.js";
import type { SelectedSessionInput, SessionInputDispatchResult } from "./dispatch-session-input.js";
import { sessionUnavailable } from "./output-recovery-authority.js";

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

/** The selected tab cannot send now. Nothing was registered for this input. */
function unselected(error: unknown): MobileSessionReadReply {
  const kept = sessionUnavailable(error);
  return {
    error: kept
      ? { ...kept, data: { delivery: "not_sent" } }
      : { code: sessionAccessRevoked, message: "Session selection is unavailable" },
  };
}

/** Validate the authenticated work target and the whole batch before allocating tickets. */
export async function preparePhoneInputAttachments(
  deps: Pick<PhoneSessionInputCommands, "capture"> & {
    uploads: WorkUploads;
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
  const { modelKey, nativeConnectionId, uploads, resumable, ...key } = parsed.data;
  const { viewerId, deviceId } = request;
  let authority: SelectedSessionInput;
  try {
    authority = await deps.capture(viewerId, deviceId, key, lifetime);
  } catch (error) {
    return unselected(error);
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
    } catch (error) {
      return unselected(error);
    }
    if (modelKey && (nativeConnectionId || !parseExternalRuntimeModelKey(modelKey)))
      return { error: { code: -32602, message: "请选择有效的外部运行时模型。" } };
    const tickets = deps.uploads.beginForInput(
      deviceId,
      { ...key, viewerId },
      uploads,
      resumable,
    );
    return { result: tickets };
  } catch (error) {
    return {
      error: {
        code: mobileUploadErrorCode(error) ?? -32602,
        message: error instanceof Error ? error.message : "Upload unavailable",
      },
    };
  } finally {
    authority.release();
  }
}

/**
 * A phone replaces a new Session that never answered for its first message. The
 * grant to write there ends first, so what the Host has on record is final:
 * throws when one of these inputs arrived.
 */
export async function settleUnansweredInputs(
  deps: {
    endFresh(deviceId: string, sessionId: string): boolean;
    lookup(
      deviceId: string,
      key: SessionInputKey,
      lifetime: AbortSignal,
    ): Promise<MobileSessionReadReply>;
  },
  deviceId: string,
  inputs: readonly SessionInputKey[],
): Promise<void> {
  const arrived = () =>
    new Error("第一条消息可能已经到达电脑，没有重新创建会话。请先在会话列表里查看。");
  for (const { sessionId } of inputs) if (!deps.endFresh(deviceId, sessionId)) throw arrived();
  const lifetime = AbortSignal.timeout(HOST_SETTLE_MS);
  for (const key of inputs) {
    const reply = await deps.lookup(deviceId, key, lifetime);
    if ("error" in reply) {
      // An unregistered Session has no read grant. Check for a record below.
      if (reply.error.code === sessionAccessRevoked) continue;
      throw new Error(reply.error.message);
    }
    const { status } = sessionV3["session-v2/sessions/getInputReceipt"].result.parse(reply.result);
    if (status === "accepted" || status === "unknown") throw arrived();
  }
  // A damaged record can also return accessRevoked. Recheck every directory
  // after the last asynchronous lookup, including those checked first.
  for (const { sessionId } of inputs) {
    assertDesktopSessionId(sessionId);
    if (lstatSync(join(sessionsRoot(), sessionId), { throwIfNoEntry: false })) throw arrived();
  }
}

type QueueItems = readonly Pick<
  SessionV3Result<"session-v2/sessions/queue">["items"][number],
  "inputId" | "payload"
>[];
function queuedUploads(items: QueueItems): Map<string, string> {
  const uploads = new Map<string, string>();
  for (const { inputId, payload } of items)
    for (const file of Array.isArray(payload?.attachments) ? payload.attachments : [])
      if (file && typeof file === "object" && !Array.isArray(file) && file.transport === "upload")
        uploads.set(String(file.uploadId), inputId);
  return uploads;
}

/**
 * One queue action of a phone. Files of a queued message are not claimed until
 * its turn comes, on whatever connection the phone has then, so they are kept
 * for as long as the queue lists the message.
 */
export async function phoneSessionQueue(
  uploads: Pick<MobileUploadService, "holdQueued" | "followQueue">,
  deviceId: string,
  { action, ...session }: SessionV3Params<"session-v2/sessions/queue">,
  request: () => Promise<MobileSessionReadReply>,
): Promise<MobileSessionReadReply> {
  // Before the entry exists: a reply lost with the connection must not lose the files.
  if (
    action.kind === "enqueue" &&
    !uploads.holdQueued(deviceId, session, queuedUploads([action.item]))
  )
    return { error: { code: -32602, message: "An attachment is no longer available" } };
  const reply = await request();
  if ("result" in reply) {
    const { items, version } = reply.result as SessionV3Result<"session-v2/sessions/queue">;
    const waiting = items.filter((item) => item.mine && item.status !== "rejected");
    await uploads.followQueue(deviceId, session, queuedUploads(waiting), version);
  }
  return reply;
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
  } catch (error) {
    return "error" in prior ? prior : unselected(error);
  }
  try {
    if ("error" in prior && !authority.draft) return prior;
    try {
      authority.assertCurrent();
    } catch (error) {
      return unselected(error);
    }
    let failure: Extract<MobileSessionReadReply, { error: unknown }> | undefined;
    let renewAfterMs: number | undefined;
    const { receipt, fresh } = await submitSessionInput({
      async reserve() {
        const admitted = await deps.reserve(deviceId, submitted, lifetime, authority.draft);
        if ("token" in admitted) {
          if (admitted.registered) authority = { ...authority, draft: undefined };
          if (admitted.bot) authority = { ...authority, bot: admitted.bot };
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
