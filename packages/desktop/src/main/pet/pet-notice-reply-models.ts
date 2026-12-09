import {
  SettingsManager,
  createLLMClient,
  resolveAuxKey,
  resolveLLMConfigForTag,
  type LLMConfig,
} from "@cjhyy/code-shell-core";
import { petChatModelKeyFromSettings } from "../../shared/pet-settings.js";
import { sessionModelKeyFromSettings } from "../../shared/session-model-default.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import type { ReplyModel } from "./pet-notice-reply-interpreter.js";
import { SameModelSkipped } from "./pet-proactive-models.js";
import { withDesktopSessionModelTrace } from "../auxiliary-model-tracing.js";

type ReplyRequest = Parameters<ReplyModel>[0];
type Settings = ReturnType<SettingsManager["get"]>;

/** A Host-owned external interpreter, separate from Mimi's shared manager Session. */
export type ExternalReplyModel = (modelKey: string, request: ReplyRequest) => Promise<string>;

export interface ReplyModelOptions {
  maxTokens?: number;
  /**
   * Ask exactly this model (an external runtime key or a text connection)
   * instead of following Mimi. Nothing else is tried when it fails.
   */
  modelKey?: string;
  /** Trace native calls and charge them to Mimi's Session when it is known. */
  accounting?: {
    sessionsRootDir: string;
    sessionId: () => string | undefined;
    purpose: string;
  };
  external?: ExternalReplyModel;
  readSettings?: () => Settings;
  callNative?: (
    config: LLMConfig,
    request: ReplyRequest,
    bounds: { maxTokens: number },
  ) => Promise<string>;
}

/** An empty key pins nothing: the chain follows Mimi as if none was given. */
function pinnedModelKey(options: Pick<ReplyModelOptions, "modelKey">): string | undefined {
  return options.modelKey || undefined;
}

/** The pinned model, else Mimi's own, else the default session model. */
function selectedModelKey(settings: Settings, options: Pick<ReplyModelOptions, "modelKey">) {
  return (
    pinnedModelKey(options) ??
    petChatModelKeyFromSettings(settings) ??
    sessionModelKeyFromSettings(settings)
  );
}

/**
 * Which kind of model `createReplyModels` would ask with the same options,
 * without asking it. "none": an API model is needed and none resolves.
 */
export function replyModelChannel(
  cwd: string,
  options: Pick<ReplyModelOptions, "modelKey" | "readSettings"> = {},
): "external" | "api" | "none" {
  let settings: Settings;
  try {
    settings = options.readSettings?.() ?? new SettingsManager(cwd, "full").get();
  } catch {
    return "none";
  }
  const selected = selectedModelKey(settings, options);
  if (parseExternalRuntimeModelKey(selected)) return "external";
  const usable = (pick: string | undefined) => resolveLLMConfigForTag(settings, "text", pick);
  const pinned = pinnedModelKey(options);
  if (pinned) return usable(pinned)?.modelKey === pinned ? "api" : "none";
  return (usable(resolveAuxKey(settings)) ?? usable(selected ?? undefined)) ? "api" : "none";
}

/**
 * Snapshot the effective provider for one interpretation. External selections
 * never admit a native candidate; native selections retain auxiliary → main.
 * The caller builds a fresh chain for each owner reply, so settings changes
 * apply on the next message without changing an in-flight request's provider.
 */
export function createReplyModels(cwd: string, options: ReplyModelOptions = {}): ReplyModel[] {
  let settings: Settings;
  try {
    settings = options.readSettings?.() ?? new SettingsManager(cwd, "full").get();
  } catch (error) {
    return [
      async () => {
        throw error;
      },
    ];
  }
  const selected = selectedModelKey(settings, options);
  if (parseExternalRuntimeModelKey(selected)) {
    return [
      async (request) => {
        request.signal.throwIfAborted();
        if (!options.external) throw new Error("外部模型尚未就绪，未切换到 API 模型。");
        return options.external(selected!, request);
      },
    ];
  }
  const aux = resolveAuxKey(settings);
  const main = selected ?? undefined;
  const callNative =
    options.callNative ??
    (async (resolved, { systemPrompt, user, signal }, bounds) => {
      const client = await createLLMClient(resolved);
      const response = await client.createMessage({
        systemPrompt,
        messages: [{ role: "user", content: user }],
        tools: [],
        reasoning: { mode: "off" },
        requestVisible: false,
        // A small JSON object: the owner's words are never echoed back at length
        // (a brief's write-up asks for more).
        maxTokens: bounds.maxTokens,
        signal,
      });
      return response.text ?? "";
    });
  const call =
    (pick: string | undefined, deduplicate = false, exact = false): ReplyModel =>
    async (request) => {
      request.signal.throwIfAborted();
      const resolved = resolveLLMConfigForTag(settings, "text", pick);
      if (!resolved) throw new Error("未配置可用的文本模型。");
      // A pinned connection that no longer resolves must not become another one.
      if (exact && resolved.modelKey !== pick)
        throw new Error("所选模型已不可用，未换用其他模型。");
      // The same model as the one tried before: asking it again cannot help.
      const earlier = deduplicate ? resolveLLMConfigForTag(settings, "text", aux) : null;
      if (earlier && JSON.stringify(earlier) === JSON.stringify(resolved))
        throw new SameModelSkipped();
      const run = () => callNative(resolved, request, { maxTokens: options.maxTokens ?? 1_000 });
      const accounting = options.accounting;
      const sessionId = accounting?.sessionId();
      return accounting && sessionId
        ? withDesktopSessionModelTrace(
            accounting.sessionsRootDir,
            sessionId,
            accounting.purpose,
            run,
          )
        : run();
    };
  const pinned = pinnedModelKey(options);
  return pinned ? [call(pinned, false, true)] : [call(aux), call(main, true)];
}
