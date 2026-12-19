import { sessionAttachmentParamsV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  desktopSessionAttachmentBytes,
  desktopSessionAttachmentMethod,
  type SessionAttachmentReply,
} from "../../shared/session-transport.js";
import { InvalidParams, type DesktopHostMethod } from "./server.js";
import { sessionAttachmentLocator } from "./session-history-attachment-operation.js";
import type { sessionV2Methods } from "./session-v2-methods.js";

type Reads = ReturnType<typeof sessionV2Methods>;
type ReadHistory = Parameters<typeof sessionAttachmentLocator>[0];

/**
 * The local workbench reads one original with its own v3 port's history
 * grant. The server dispatches it only after this port's latest v3 hello
 * offered Item reads, and rechecks the window lease before delivery.
 */
export function desktopSessionAttachment(
  sessionReads: Pick<Reads, "mobileAttachmentV3" | "desktopHistoryAuthority">,
  readHistory: ReadHistory,
): [typeof desktopSessionAttachmentMethod, DesktopHostMethod] {
  const locate = sessionAttachmentLocator(readHistory);
  return [
    desktopSessionAttachmentMethod,
    {
      historyRead: "session-v2",
      sessionId(params) {
        const parsed = sessionAttachmentParamsV3.safeParse(params);
        if (!parsed.success) throw new InvalidParams();
        return parsed.data.sessionId;
      },
      async run(ctx, params): Promise<SessionAttachmentReply> {
        if (ctx.sessionProtocol !== 3) return { status: "denied" };
        const result = await sessionReads.mobileAttachmentV3(
          params,
          sessionReads.desktopHistoryAuthority(ctx),
          ctx.documentSignal,
          locate,
        );
        ctx.assertCurrent();
        if (result.status !== "ok") return { status: result.status };
        if (result.bytes.byteLength > desktopSessionAttachmentBytes)
          return { status: "unavailable" };
        return { status: "ok", name: result.name, mime: result.mime, bytes: result.bytes };
      },
    },
  ];
}
