import type {
  SessionHistoryReadCommand,
  SessionHistoryReadReply,
} from "@cjhyy/code-shell-host/session-v2";
import type { BusinessMethods } from "../../host/composition/business-calls.js";
import type { SessionReadAuthority, sessionV2Methods } from "./session-v2-methods.js";

type AttachmentCommand = Extract<SessionHistoryReadCommand, { read: "attachment" }>;
type Reads = ReturnType<typeof sessionV2Methods>;
type Locate = Parameters<Reads["mobileAttachmentV3"]>[3];

/** The Host index locates the Item's private file reference; it never leaves the Host. */
export function sessionAttachmentLocator(
  readHistory: (command: AttachmentCommand) => Promise<SessionHistoryReadReply<AttachmentCommand>>,
): Locate {
  return async (context, address) => {
    const result = await readHistory({ read: "attachment", params: address, context });
    return result.status === "sourceFailed" ? { status: "unavailable" } : result;
  };
}

export function sessionHistoryAttachmentOperation(
  sessionReads: Pick<Reads, "mobileAttachmentV3">,
  mobileSessionAuthority: (deviceId: string, assertCurrent: () => void) => SessionReadAuthority,
  readHistory: (command: AttachmentCommand) => Promise<SessionHistoryReadReply<AttachmentCommand>>,
): Pick<BusinessMethods, "mobile/sessionAttachmentV3"> {
  const locate = sessionAttachmentLocator(readHistory);
  return {
    "mobile/sessionAttachmentV3": ({ deviceId, params }, grant) =>
      sessionReads.mobileAttachmentV3(
        params,
        mobileSessionAuthority(deviceId, grant.assertCurrent),
        grant.signal,
        locate,
      ),
  };
}
