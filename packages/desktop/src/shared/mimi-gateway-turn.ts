import type {
  InputAttachmentMeta,
  PetChatControlRequest,
  PetChatControlResult,
} from "@cjhyy/code-shell-pet/host";
import type { enrichPetChatReplyWithHostActions } from "../main/pet/host-action-reply.js";

export type MimiGatewayInput = Pick<PetChatControlRequest, "message" | "origin"> & {
  sessionId: string;
  attachments: InputAttachmentMeta[];
  handoff?: string;
  typingRequestId?: string;
  /**
   * Set only by Main for the paired phone app, never from an IM request: the
   * turn keeps desktop reply semantics and is written to Mimi's Session.
   */
  entrance?: "mobile-app";
  /** Phone-chosen id ("mobile-…"), so the phone can find its input in the Session. */
  clientMessageId?: string;
};
export interface MimiGatewayNative {
  /** The owner's message is in Mimi's chat and on its way to her. */
  submitted(): void;
  attachmentsSent(): Promise<void>;
}
export type MimiGatewayResult = PetChatControlResult;
export type MimiReplyRender = {
  baseText: string;
  executions: Parameters<typeof enrichPetChatReplyWithHostActions>[1];
  options: Omit<Parameters<typeof enrichPetChatReplyWithHostActions>[2], "qrDir" | "renderQrPng">;
};
export interface MimiReplyOperations {
  "mimi/renderReply": {
    input: MimiReplyRender;
    result: Awaited<ReturnType<typeof enrichPetChatReplyWithHostActions>>;
  };
}
