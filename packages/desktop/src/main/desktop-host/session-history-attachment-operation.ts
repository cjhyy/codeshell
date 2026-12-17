import type {
  SessionHistoryReadCommand,
  SessionHistoryReadReply,
} from "@cjhyy/code-shell-host/session-v2";
import type { BusinessMethods } from "../../host/composition/business-calls.js";
import type { SessionReadAuthority, sessionV2Methods } from "./session-v2-methods.js";

type AttachmentCommand = Extract<SessionHistoryReadCommand, { read: "attachment" }>;

export function sessionHistoryAttachmentOperation(
  sessionReads: Pick<ReturnType<typeof sessionV2Methods>, "mobileAttachmentV3">,
  mobileSessionAuthority: (deviceId: string, assertCurrent: () => void) => SessionReadAuthority,
  readHistory: (command: AttachmentCommand) => Promise<SessionHistoryReadReply<AttachmentCommand>>,
): Pick<BusinessMethods, "mobile/sessionAttachmentV3"> {
  return {
    "mobile/sessionAttachmentV3": ({ deviceId, params }, grant) =>
      sessionReads.mobileAttachmentV3(
        params,
        mobileSessionAuthority(deviceId, grant.assertCurrent),
        grant.signal,
        async (context, address) => {
          const result = await readHistory({ read: "attachment", params: address, context });
          return result.status === "sourceFailed" ? { status: "unavailable" } : result;
        },
      ),
  };
}
