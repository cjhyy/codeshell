import { randomUUID } from "node:crypto";
import {
  parseExternalRuntimeModelKey,
  type ExternalRuntimeKind,
} from "@cjhyy/code-shell-core/browser/session";
import {
  NOTICE_REPLY_QUESTION_PREFIX,
  type HiddenQuestionPrefix,
} from "../../shared/hidden-questions.js";
import type { ExternalReplyModel } from "./pet-notice-reply-models.js";

/**
 * Why a hidden question got no answer. `reported`: the runtime ended the turn
 * and said why, and the error's message is its own words; every other reason
 * is CodeShell's, and its message is the kind's own sentence.
 */
export type ExternalReplyFailure =
  | "invalid-model"
  | "not-ready"
  | "changed"
  | "cancelled"
  | "no-answer"
  | "reported";

/** A hidden question's own failure, told by its reason so a caller never reads its words. */
export class ExternalReplyError extends Error {
  readonly code: ExternalReplyFailure;
  constructor(code: ExternalReplyFailure, message: string) {
    super(message);
    this.name = "ExternalReplyError";
    this.code = code;
  }
}

/** What a hidden question's errors say, each a whole sentence of its own. */
export interface ExternalReplyMessages {
  invalidModel: string;
  notReady: string;
  /** The runtime changed while the question was out. */
  changed: string;
  /** Only when the caller aborted without a reason. */
  cancelled: string;
  /** The runtime ended the turn without an answer and said nothing. */
  failed: string;
}

/** What one kind of hidden question runs as; the default is the notice-reply interpreter. */
export interface ExternalReplyModelKind {
  preset: "pet-notice-reply" | "focus-organize";
  traceSource: string;
  /** Hidden Session id prefix, one the start-up sweep knows; a random UUID follows. */
  sessionPrefix: HiddenQuestionPrefix;
  /** What its errors say; defaults to the notice reply's. */
  messages?: ExternalReplyMessages;
  /** Remove what the stopped hidden Session left in CodeShell's own store. */
  discard?(sessionId: string): Promise<void>;
}

const NOTICE_REPLY_MESSAGES: ExternalReplyMessages = {
  invalidModel: "外部通知回复模型配置无效，未切换到 API 模型。",
  notReady: "外部通知回复模型尚未就绪，未切换到 API 模型。",
  changed: "通知回复运行环境已改变，请重试。",
  cancelled: "通知回复解读已取消。",
  failed: "外部通知回复解读失败，未切换到 API 模型。",
};

const NOTICE_REPLY: ExternalReplyModelKind = {
  preset: "pet-notice-reply",
  traceSource: "pet-notice-reply-external",
  sessionPrefix: NOTICE_REPLY_QUESTION_PREFIX,
};

/** What a hidden question needs of the external runtime control. */
export interface PetHiddenQuestionRuntime {
  readonly epoch: number;
  ensure(request: {
    kind: ExternalRuntimeKind;
    sessionId: string;
    cwd: string;
    modelKey: string;
    model: string;
    permissionMode: "default";
    authorize: () => void;
    toolProfile: { preset: ExternalReplyModelKind["preset"]; instructions: string };
  }): Promise<unknown>;
  send(
    sessionId: string,
    input: { text: string; injected: true; disableGoal: true; modelTraceSource: string },
  ): Promise<{ ok: boolean; text?: string }>;
  stop(sessionId: string): Promise<void>;
}

/** Hidden, tool-free interpreter calls never share Mimi's conversation or cancel one another. */
export function createPetExternalReplyModel(deps: {
  service(): PetHiddenQuestionRuntime | null;
  cwd: string;
  kind?: ExternalReplyModelKind;
}): ExternalReplyModel {
  const kind = deps.kind ?? NOTICE_REPLY;
  const messages = kind.messages ?? NOTICE_REPLY_MESSAGES;
  return async (modelKey, { systemPrompt, user, signal }) => {
    signal.throwIfAborted();
    const parsed = parseExternalRuntimeModelKey(modelKey);
    if (!parsed?.model || parsed.runtimeId)
      throw new ExternalReplyError("invalid-model", messages.invalidModel);
    const service = deps.service();
    if (!service) throw new ExternalReplyError("not-ready", messages.notReady);
    const sessionId = `${kind.sessionPrefix}${randomUUID()}`;
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (deps.service()?.epoch !== service.epoch)
        throw new ExternalReplyError("changed", messages.changed);
    };
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= service.stop(sessionId));
    let rejectAbort!: (reason: unknown) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    void aborted.catch(() => undefined);
    const onAbort = () => {
      rejectAbort(signal.reason ?? new ExternalReplyError("cancelled", messages.cancelled));
      void stop().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      assertCurrent();
      await Promise.race([
        service.ensure({
          kind: parsed.kind,
          sessionId,
          cwd: deps.cwd,
          modelKey,
          model: parsed.model,
          permissionMode: "default",
          authorize: assertCurrent,
          toolProfile: { preset: kind.preset, instructions: systemPrompt },
        }),
        aborted,
      ]);
      assertCurrent();
      const outcome = await Promise.race([
        service.send(sessionId, {
          text: user,
          injected: true,
          disableGoal: true,
          modelTraceSource: kind.traceSource,
        }),
        aborted,
      ]);
      assertCurrent();
      if (!outcome.ok)
        throw outcome.text
          ? new ExternalReplyError("reported", outcome.text)
          : new ExternalReplyError("no-answer", messages.failed);
      return outcome.text ?? "";
    } finally {
      signal.removeEventListener("abort", onAbort);
      // A stop that fails never replaces the answer or the original error. The runtime may
      // still be alive then, so its Session is left for the startup sweep instead of removed.
      const stopped = await stop().then(
        () => true,
        () => false,
      );
      // Only after the runtime is gone, and never instead of the answer or its error.
      if (stopped) await kind.discard?.(sessionId).catch(() => undefined);
    }
  };
}
