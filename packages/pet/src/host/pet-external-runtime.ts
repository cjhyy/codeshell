import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core/extension";
import { type EngineResult } from "@cjhyy/code-shell-core/extension/host";
import {
  MAX_MIMI_LEDGER_CONTEXT_LENGTH,
  PET_BEHAVIOR_PROFILE,
  validatePetRunParams,
} from "../index.js";
import { MAX_RUNTIME_CONTEXT_LENGTH, readPetWorldContext } from "../index.protocol.js";
import {
  assertClientSessionId,
  externalRuntimeModelKey,
  parseExternalRuntimeModelKey,
  type ExternalRuntimeKind,
} from "@cjhyy/code-shell-core/browser/session";
import { dlog } from "./log.js";
import { type InputAttachmentMeta } from "./host-contracts.js";
import { readPetExternalOutput, type PetExternalReceipt } from "./pet-external-output.js";
import { readPetStagedImage } from "./pet-delegation-attachments.js";
import { stringifyBoundedPetWorld } from "./pet-dispatch-helpers.js";

interface PetTurnAttachment {
  kind: "image";
  path: string;
  imageContentOnly: true;
  mime?: string;
  detail?: "low" | "standard" | "high";
}

interface PetManagerToolPreset {
  preset: "pet-manager";
  tools?: string[];
  profileParams?: Record<string, unknown>;
}

/** The external runtime control, as Mimi's own chat uses it. */
export interface PetExternalChatRuntime {
  ensure(request: {
    kind: ExternalRuntimeKind;
    sessionId: string;
    cwd: string;
    modelKey?: string;
    model: string;
    permissionMode: "default";
    toolProfile: PetManagerToolPreset;
    authorize: () => void;
    initialContext?: string;
  }): Promise<{ submissionTarget?: string }>;
  send(
    sessionId: string,
    input: {
      submissionTarget?: string;
      text: string;
      displayText: string;
      transcriptContent: string;
      omitTraceContent?: true;
      attachments?: PetTurnAttachment[];
      clientMessageId?: string;
      injected?: true;
      disableGoal: true;
      modelTraceSource: string;
    },
  ): Promise<{
    ok: boolean;
    reason: EngineResult["reason"];
    completionKind?: EngineResult["completionKind"];
    text?: string;
    profileResult?: Record<string, unknown>;
    receipt?: PetExternalReceipt;
  }>;
  stop(sessionId: string): Promise<void>;
}

/** One stored transcript event, with the fields the handoff text is built from. */
export interface PetTranscriptEvent {
  id: string;
  type: string;
  timestamp: number;
  turnNumber: number;
  data: Record<string, unknown>;
}

/** What Mimi's external chat needs of the Host around the runtime itself. */
export interface PetExternalChatHost {
  /** Largest image Claude Code accepts. */
  readonly claudeImageBytes: number;
  /** Largest image the Host stages. */
  readonly stagedImageBytes: number;
  history(sessionId: string): Promise<PetTranscriptEvent[]>;
  /** The bounded context a new provider thread starts from. */
  handoff(events: readonly PetTranscriptEvent[]): string | undefined;
  /** Drop the provider's resume key. Throws when it cannot be removed. */
  removeBinding(sessionId: string): void;
}

type Service = PetExternalChatRuntime;
type Response =
  | { ok: true; result: EngineResult }
  | {
      ok: false;
      message: string;
      reason?: "replay_incomplete";
      /** The failure is recorded for this message id: sending it again only replays it. */
      settled?: true;
      archived?: true;
    };

const unknownOutput = (): Response => ({
  ok: false,
  reason: "replay_incomplete",
  message: "原外部聊天已接纳，完整回复无法恢复。请查看原会话。",
});

function includesStagedPixels(file: InputAttachmentMeta): boolean {
  return (
    file.kind === "image" &&
    file.vision?.include !== false &&
    (!file.vision?.mediaPath || file.vision.mediaPath === file.absPath)
  );
}

function imagePreparationFailed(): never {
  throw new Error("无法准备本轮图片，请重新选择图片后发送。");
}

/** The CLI opens paths later. Give it only the bytes verified for this turn. */
async function withGatewayImages(
  images: InputAttachmentMeta[],
  scope: { cwd: string; sessionId: string; maxImageBytes: number },
  send: (attachments: PetTurnAttachment[]) => ReturnType<Service["send"]>,
): ReturnType<Service["send"]> {
  if (!images.length) return send([]);
  if (images.length > 4 || images.reduce((sum, image) => sum + image.size, 0) > 20 * 1024 * 1024)
    throw new Error("IM 附件超过大小限制");
  const directory = await fs
    .mkdtemp(join(tmpdir(), "codeshell-mimi-image-"))
    .catch(imagePreparationFailed);
  try {
    const attachments: PetTurnAttachment[] = [];
    for (const image of images) {
      const bytes = await readPetStagedImage(scope, image, scope.maxImageBytes);
      const path = join(directory, `${attachments.length}${extname(image.absPath)}`);
      await fs.writeFile(path, bytes, { flag: "wx", mode: 0o600 }).catch(imagePreparationFailed);
      attachments.push({
        kind: "image",
        path,
        imageContentOnly: true,
        mime: image.mime,
        detail: image.vision?.detail,
      });
    }
    return await send(attachments);
  } finally {
    // A cleanup error after a completed CLI call must not mask its durable receipt.
    await fs
      .rm(directory, { recursive: true, force: true, maxRetries: 3 })
      .catch((error) => dlog("main", "pet.external.image_cleanup_failed", { code: error?.code }));
  }
}

/** Uses the same Pet profile, deferred requests and receipts as the native manager. */
export function createPetExternalRuntime(deps: {
  service(): Service | null;
  cwd: string;
  manager?: SessionManager;
  host: PetExternalChatHost;
  supportsVision?(modelKey: string): Promise<boolean>;
}) {
  const manager = deps.manager ?? new SessionManager();
  const tails = new Map<string, Promise<unknown>>();
  const generations = new Map<string, number>();

  function restoreOutput(result: EngineResult, receipt: PetExternalReceipt): Response {
    const text = readPetExternalOutput(receipt, manager.getStorageDir());
    return text === undefined ? unknownOutput() : { ok: true, result: { ...result, text } };
  }

  function session(sessionId: string) {
    assertClientSessionId(sessionId);
    return manager.exists(sessionId)
      ? manager.resume(sessionId)
      : manager.create(deps.cwd, "", "", sessionId, null, "desktop", "pet");
  }

  async function resetContext(sessionId: string): Promise<void> {
    const service = deps.service();
    if (!service) throw new Error("外部聊天运行时尚未就绪，请稍后重试。");
    await service.stop(sessionId);
    // Removing a resume key must succeed: otherwise /clear could revive old context.
    deps.host.removeBinding(sessionId);
  }

  async function runExclusive(
    params: Record<string, unknown>,
    generation: number,
  ): Promise<Response> {
    const model = typeof params.model === "string" ? params.model : undefined;
    const parsed = parseExternalRuntimeModelKey(model);
    if (!parsed?.model || parsed.runtimeId !== undefined)
      throw new Error("请选择有效的外部聊天模型。");
    const invalid = validatePetRunParams(params);
    if (invalid) throw new Error(invalid);
    const sessionId = params.sessionId;
    assertClientSessionId(sessionId);
    const attachments: InputAttachmentMeta[] = Array.isArray(params.attachments)
      ? params.attachments
      : [];
    if (
      attachments.some(
        (item) =>
          !item ||
          item.sessionId !== sessionId ||
          !["image", "file", "directory"].includes(item.kind) ||
          typeof item.path !== "string" ||
          !item.path.trim(),
      )
    )
      throw new Error("Mimi 附件无效或不属于当前会话。");
    if (typeof params.task !== "string" || (!params.task.trim() && !attachments.length))
      throw new Error("聊天内容不能为空。");
    const assertCurrent = () => {
      if ((generations.get(sessionId) ?? 0) !== generation)
        throw new Error("外部聊天已停止，未启动新的模型请求。");
    };
    assertCurrent();
    const task = params.task.trim();
    const hashInput = (files: unknown) =>
      createHash("sha256")
        .update(JSON.stringify([task, files]))
        .digest("hex");
    // Bind IM receipts to the ordered content and the requested vision input.
    // Filenames, storage paths and staging records can all change on redelivery.
    const inputHash = hashInput(
      attachments.map((file) => {
        if (file.origin !== "im-gateway" || !/^[a-f0-9]{64}$/i.test(file.sha256)) return file;
        return {
          origin: file.origin,
          kind: file.kind,
          mime: file.mime,
          size: file.size,
          sha256: file.sha256.toLowerCase(),
          vision: includesStagedPixels(file) ? (file.vision?.detail ?? "standard") : false,
        };
      }),
    );
    const clientMessageId =
      typeof params.clientMessageId === "string" ? params.clientMessageId : undefined;
    const bundle = session(sessionId);
    if (clientMessageId) {
      const saved = bundle.transcript.findRunResultByClientMessageId(clientMessageId);
      if (saved) {
        const prior: EngineResult = { ...saved, replayed: true };
        const priorHash = prior.extensions?.externalManagerInputHash;
        if (
          priorHash &&
          priorHash !== inputHash &&
          priorHash !== hashInput(attachments) &&
          // Previously only the staging id and timestamp were excluded.
          priorHash !==
            hashInput(
              attachments.map((file) => {
                if (file.origin !== "im-gateway") return file;
                const { id: _id, createdAt: _createdAt, ...legacy } = file;
                return legacy;
              }),
            )
        )
          throw new Error("同一消息的内容发生变化，未重复执行。");
        const failure = prior.extensions?.externalRuntimeFailure;
        if (typeof failure === "string")
          return prior.reason === "replay_incomplete"
            ? unknownOutput()
            : { ok: false, settled: true, message: failure };
        if (prior.reason === "completed" && prior.text === "") {
          const runId = prior.extensions?.externalManagerOutputRunId;
          if (typeof runId === "string")
            return restoreOutput(prior, { operationId: clientMessageId, sessionId, turnId: runId });
          const accepted = bundle.transcript.findMessageByClientId(clientMessageId);
          const reference =
            accepted &&
            bundle.transcript
              .getEvents("external_run_result")
              .some(
                ({ data }) =>
                  data.version === 1 &&
                  data.turnId === accepted.id &&
                  data.operationId === clientMessageId &&
                  data.outputReferenced === true,
              );
          if (reference) {
            return restoreOutput(prior, {
              operationId: clientMessageId,
              sessionId,
              turnId: accepted.id,
            });
          }
        }
        return { ok: true, result: prior };
      }
      if (bundle.transcript.hasClientMessageId(clientMessageId)) return unknownOutput();
    }
    const service = deps.service();
    if (!service) throw new Error("外部聊天运行时尚未就绪；未切换到 API 模型。");

    const allProfileParams = (params.profileParams ?? {}) as Record<string, unknown>;
    const { sessionReferenceContext: _sessionReferenceContext, ...turnToolParams } =
      allProfileParams;
    const referenceContext = PET_BEHAVIOR_PROFILE.buildTransientContext?.(allProfileParams);
    const toolProfile: PetManagerToolPreset = {
      preset: "pet-manager",
      ...(Array.isArray(params.toolAllowlist)
        ? {
            tools: params.toolAllowlist.filter((name): name is string => typeof name === "string"),
          }
        : {}),
      profileParams: turnToolParams,
    };
    // External providers receive the same bounded world the native manager
    // uses, rendered here with both sets of fields for their text input.
    const profileParams = toolProfile.profileParams ?? {};
    const current = Object.prototype.hasOwnProperty.call(profileParams, "runtimeContext")
      ? profileParams.runtimeContext
      : params.petRuntimeContext;
    const world = readPetWorldContext(current, MAX_RUNTIME_CONTEXT_LENGTH);
    const runtimeContext = stringifyBoundedPetWorld({
      ...world,
      ...readPetWorldContext(profileParams.ledgerContext, MAX_MIMI_LEDGER_CONTEXT_LENGTH),
    });
    // Only this IM submission can introduce pixels. The route's retained references,
    // other file kinds and opted-out images remain available to Host-mediated delegation.
    const source = world?.currentMessageSource;
    const images =
      source && typeof source === "object" && "kind" in source && source.kind === "im-gateway"
        ? attachments.filter((item) => item.origin === "im-gateway" && includesStagedPixels(item))
        : [];
    if (
      parsed.kind === "claude-code" &&
      images.some((image) => image.size > deps.host.claudeImageBytes)
    )
      throw new Error("图片超过 Claude Code 的单图上限，请压缩图片或选择其他支持视觉的模型。");
    if (
      images.length &&
      deps.supportsVision &&
      !(await deps.supportsVision(externalRuntimeModelKey(parsed.kind, parsed.model)))
    )
      throw new Error("当前外部聊天模型不支持图片输入，请选择支持视觉的模型。");
    assertCurrent();
    const archive = params.archiveBeforeCurrentTurn as
      | {
          summary?: string;
          fallbackSummary?: string;
          segmentId?: string;
          fromClientMessageId?: string;
        }
      | undefined;
    if (archive) await resetContext(sessionId);
    const events = await deps.host.history(sessionId);
    assertCurrent();
    // Historical clients wrote a reset marker before range archives existed.
    // Intersect both boundaries, even when an older archive was written late.
    let reset = events.length - 1;
    while (reset >= 0) {
      const event = events[reset]!;
      if (event.type === "session_meta" && event.data.externalContextReset === true) break;
      reset--;
    }
    let visibleEvents = reset < 0 ? events : events.slice(reset + 1);
    if (archive) {
      // The next user record has not been admitted yet. Keep the fresh
      // provider thread empty, and anchor native replay to that same input.
      const summary = archive.summary ?? archive.fallbackSummary;
      if (summary && clientMessageId) {
        const transcript = session(sessionId).transcript;
        transcript.appendRangeArchive({
          summary,
          toClientMessageId: clientMessageId,
          ...(archive.segmentId && { segmentId: archive.segmentId }),
          ...(archive.fromClientMessageId && { fromClientMessageId: archive.fromClientMessageId }),
        });
        if (transcript.flushFailed()) throw new Error("外部聊天上下文重置未能保存。");
      }
      visibleEvents = [];
    } else if (events.length && bundle.transcript.getEvents("range_archive").length) {
      const live = new Set<string>();
      bundle.transcript.toMessagesWithIndex(undefined, live);
      visibleEvents = visibleEvents.filter((event) => live.has(event.id));
    }
    const lastUser = [...visibleEvents]
      .reverse()
      .find(
        (event) =>
          event.type === "message" && event.data.role === "user" && event.data.injected !== true,
      );
    const lastReceipt = [...visibleEvents]
      .reverse()
      .find(
        (event) =>
          event.type === "run_result" &&
          event.data.clientMessageId === lastUser?.data.clientMessageId,
      );
    const receipt = lastReceipt?.data.result as EngineResult | undefined;
    // A native turn between external turns is present in the canonical history,
    // but absent from the provider thread. Restart with a bounded handoff.
    if (
      (reset >= 0 && !lastUser) ||
      (lastUser && receipt?.extensions?.externalManagerModel !== model)
    ) {
      await service.stop(sessionId);
      deps.host.removeBinding(sessionId);
    }
    const initialContext = deps.host.handoff(visibleEvents);
    const started = await service.ensure({
      kind: parsed.kind,
      sessionId,
      cwd: deps.cwd,
      modelKey: model,
      model: parsed.model,
      permissionMode: "default",
      toolProfile,
      authorize: assertCurrent,
      ...(initialContext ? { initialContext } : {}),
    });
    try {
      assertCurrent();
    } catch (error) {
      await service.stop(sessionId);
      throw error;
    }
    const displayText =
      task || (attachments.every((item) => item.kind === "image") ? "图片" : "附件");
    const usageBefore = manager.readSessionState(sessionId)?.tokenUsage;
    const imageScope = { cwd: deps.cwd, sessionId, maxImageBytes: deps.host.stagedImageBytes };
    const outcome = await withGatewayImages(images, imageScope, (verified) => {
      assertCurrent();
      return service.send(sessionId, {
        ...(started.submissionTarget ? { submissionTarget: started.submissionTarget } : {}),
        text: `${PET_BEHAVIOR_PROFILE.runtimeContextHeading}\n<pet-world>\n${runtimeContext}\n</pet-world>\n\n${referenceContext ? `${referenceContext}\n\n` : ""}${task}`,
        displayText,
        transcriptContent: displayText,
        ...(referenceContext ? { omitTraceContent: true } : {}),
        ...(verified.length ? { attachments: verified } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(params.injected === true ? { injected: true } : {}),
        disableGoal: true,
        modelTraceSource: "pet-chat-external",
      });
    });
    const failed =
      !outcome.ok && outcome.reason !== "aborted_streaming" && outcome.reason !== "aborted_tools";
    const failure =
      outcome.text ||
      (outcome.reason === "max_turns"
        ? "外部聊天已达到最大轮数，未切换到 API 模型。"
        : "外部聊天执行失败，未切换到 API 模型。");
    const reference = outcome.ok && outcome.receipt?.outputReferenced ? outcome.receipt : undefined;
    if (
      reference &&
      (reference.sessionId !== sessionId || reference.operationId !== clientMessageId)
    )
      return unknownOutput();
    const finalState = manager.readSessionState(sessionId);
    const promptTokens = Math.max(
      0,
      (finalState?.tokenUsage?.promptTokens ?? 0) - (usageBefore?.promptTokens ?? 0),
    );
    const completionTokens = Math.max(
      0,
      (finalState?.tokenUsage?.completionTokens ?? 0) - (usageBefore?.completionTokens ?? 0),
    );
    const transcript = clientMessageId ? manager.resume(sessionId).transcript : undefined;
    // A stop during admission can leave a marker without its exclusive end
    // anchor. Only acknowledge a clear that native replay can actually apply.
    const contextArchived = !!(
      archive?.summary &&
      clientMessageId &&
      transcript?.hasClientMessageId(clientMessageId) &&
      transcript.findLastEvent(
        (event) =>
          event.type === "range_archive" &&
          event.data.toClientMessageId === clientMessageId &&
          event.data.summary === archive.summary &&
          event.data.fromClientMessageId === archive.fromClientMessageId,
      )
    );
    const result: EngineResult = {
      sessionId,
      ...(finalState?.runId ? { runId: finalState.runId } : {}),
      text: outcome.ok ? (outcome.text ?? "") : "",
      reason: outcome.reason,
      ...(outcome.completionKind ? { completionKind: outcome.completionKind } : {}),
      turnCount: 1,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
      extensions: {
        externalManagerModel: model,
        externalManagerInputHash: inputHash,
        ...(archive?.summary && clientMessageId && { contextArchived }),
        ...(reference ? { externalManagerOutputRunId: reference.turnId } : {}),
        ...(!failed && outcome.profileResult ? { pet: outcome.profileResult } : {}),
        ...(failed ? { externalRuntimeFailure: failure } : {}),
      },
    };
    // Persist BEFORE the dispatcher executes any deferred host action. The same
    // upstream message can be replayed after an app/gateway restart without a
    // second provider request; host-action receipts guard the side effects.
    if (clientMessageId && transcript) {
      transcript.appendRunResult(clientMessageId, result);
      if (transcript.flushFailed())
        throw new Error("外部聊天回复未能保存，请查看原会话；未重复执行。");
    }
    if (outcome.reason === "replay_incomplete") return unknownOutput();
    if (failed)
      return {
        ok: false,
        ...(clientMessageId && { settled: true as const }),
        ...(contextArchived && { archived: true as const }),
        message: failure,
      };
    if (reference) return restoreOutput(result, reference);
    return { ok: true, result };
  }

  return {
    run(params: Record<string, unknown>): Promise<Response> {
      const sessionId = params.sessionId;
      assertClientSessionId(sessionId);
      const generation = generations.get(sessionId) ?? 0;
      const operation = (tails.get(sessionId) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => runExclusive(params, generation));
      tails.set(sessionId, operation);
      void operation
        .finally(() => {
          if (tails.get(sessionId) === operation) tails.delete(sessionId);
        })
        .catch(() => undefined);
      return operation;
    },
    async stop(sessionId: string): Promise<void> {
      assertClientSessionId(sessionId);
      generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
      const service = deps.service();
      if (!service) throw new Error("外部聊天运行时尚未就绪。");
      await service.stop(sessionId);
    },
    resetContext,
  };
}
