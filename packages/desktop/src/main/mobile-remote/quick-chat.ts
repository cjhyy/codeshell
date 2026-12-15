import { createHash, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createLLMClient, sessionsRoot, type LLMConfig } from "@cjhyy/code-shell-core";
import {
  configuredTextModelSnapshot,
  readConfiguredTextModelSource,
  withModelTraceContext,
} from "@cjhyy/code-shell-core/internal";

/**
 * The phone's "quick chat": a short, temporary, text-only conversation with
 * this workspace's configured native text model. It never creates, reads or
 * changes a Session, offers no tools, and keeps no text after a short
 * de-duplication window. The phone holds the conversation and sends its own
 * bounded history with every question.
 */
export const MOBILE_QUICK_CHAT_PATH = "/api/v1/mobile-workbench/quick-chat";

/**
 * Every `*Chars` limit counts Unicode code points (what `[...text].length`
 * gives), never UTF-16 units, so an emoji counts once.
 */
export const MOBILE_QUICK_CHAT_LIMITS = {
  /** Raw POST body: room for the largest valid history as plain UTF-8 JSON. */
  maxBodyBytes: 96 * 1024,
  /** user/assistant items, alternating, ending with the new question. */
  maxMessages: 12,
  /** One user item. */
  maxMessageChars: 4_000,
  /** All items together. */
  maxTotalChars: 16_000,
  /** One reply, and therefore one assistant item sent back as history. */
  maxReplyChars: 6_000,
  maxReplyTokens: 1_024,
  timeoutMs: 60_000,
  /** How long a finished request id is remembered for its exact retry. */
  dedupeTtlMs: 10 * 60_000,
  dedupeEntries: 64,
} as const;
const PER_DEVICE_CONCURRENCY = 1;
const TOTAL_CONCURRENCY = 2;
const LABEL_MAX = 80;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MODEL_TOKEN = /^[A-Za-z0-9_-]{22}$/;
/** Control characters refused in history; line breaks and tabs are ordinary text. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const CONTROL_ALL = new RegExp(CONTROL.source, "g");

const SYSTEM_PROMPT = [
  "You answer a quick question the user typed on their phone.",
  "This is a temporary side conversation: you have no tools, no files, and no access to the user's projects, sessions or computer.",
  "Reply concisely in plain text, in the user's language.",
].join("\n");

/** The model a workspace's quick chat would call; `llm` stays on this computer. */
export interface QuickChatTarget {
  connectionId: string;
  label: string;
  /** Changes whenever the connection, its credential or the workspace profile changes. */
  fingerprint: string;
  llm?: LLMConfig;
}
export type QuickChatMessage = { role: "user" | "assistant"; content: string };
export type QuickChatCompletion = (
  target: QuickChatTarget,
  input: { systemPrompt: string; messages: QuickChatMessage[]; maxTokens: number },
  signal: AbortSignal,
) => Promise<{ text: string; stopReason?: string; toolCalls?: unknown[] }>;

export interface QuickChatContext {
  deviceId: string;
  /** The pairing session the request authenticated with. */
  sessionId: string;
  cwd: string;
  isAuthorized(): Promise<boolean>;
}
export interface QuickChatRequest {
  method: string;
  body: AsyncIterable<Uint8Array | string>;
  /** Aborts when the phone's connection closes. */
  signal?: AbortSignal;
}

type ErrorCode =
  | "invalid_request"
  | "payload_too_large"
  | "request_conflict"
  | "busy"
  | "model_unavailable"
  | "model_changed"
  | "interrupted"
  | "timeout"
  | "model_failed";
/**
 * same_request: no model call happened; the same id may be sent again, but only by the user.
 * new_request: the model may have been called; never resend this id, ask again with a new one.
 * none: fix the request itself.
 */
type Retry = "same_request" | "new_request" | "none";
type Reply =
  | { status: 200; body: Record<string, unknown> }
  | { status: 400 | 401 | 404 | 409 | 413 | 429 | 502 | 503 | 504; body: Record<string, unknown> };

const MESSAGES: Record<ErrorCode, string> = {
  invalid_request: "快聊请求格式无效。",
  payload_too_large: "快聊内容太长。",
  request_conflict: "这次发送与之前的同一请求内容不同，请重新提问。",
  busy: "电脑正在回答上一条快聊，请稍后再发。",
  model_unavailable: "电脑上没有可用的文本模型，请在电脑端配置后再试。",
  model_changed: "电脑上的模型已变更，请确认后重新发送。",
  interrupted: "快聊已中断，回答未知；如需继续请重新提问。",
  timeout: "快聊超时，回答未知；如需继续请重新提问。",
  model_failed: "模型暂时无法回答，请稍后重新提问。",
};
const STATUS: Record<ErrorCode, Reply["status"]> = {
  invalid_request: 400,
  payload_too_large: 413,
  request_conflict: 409,
  busy: 429,
  model_unavailable: 503,
  model_changed: 409,
  interrupted: 409,
  timeout: 504,
  model_failed: 502,
};

type Outcome =
  | { kind: "ok"; content: string; truncated: boolean; sanitized: boolean }
  | { kind: "failed"; code: "interrupted" | "timeout" | "model_failed" | "model_changed" };
interface Entry {
  digest: string;
  deviceId: string;
  model: { label: string; token: string };
  controller: AbortController;
  waiters: number;
  /** Resolves exactly once, at the latest when the time limit passes. */
  promise: Promise<Outcome>;
  settledAt?: number;
}

function cleanLabel(value: string): string {
  const chars = [...value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()];
  return chars.length > LABEL_MAX ? chars.slice(0, LABEL_MAX - 1).join("") + "…" : chars.join("");
}

function parseBody(
  raw: string,
): { requestId: string; modelToken: string; messages: QuickChatMessage[] } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((key) => !["requestId", "modelToken", "messages"].includes(key)))
    return undefined;
  const { requestId, modelToken, messages } = v;
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return undefined;
  if (typeof modelToken !== "string" || !MODEL_TOKEN.test(modelToken)) return undefined;
  if (
    !Array.isArray(messages) ||
    !messages.length ||
    messages.length > MOBILE_QUICK_CHAT_LIMITS.maxMessages ||
    messages.length % 2 === 0
  )
    return undefined;
  let total = 0;
  const parsed: QuickChatMessage[] = [];
  for (const [index, item] of messages.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const keys = Object.keys(item);
    if (keys.length !== 2 || !keys.includes("role") || !keys.includes("content")) return undefined;
    const { role, content } = item as Record<string, unknown>;
    // Alternating, starting and ending with the user.
    const expected = index % 2 ? "assistant" : "user";
    if (role !== expected) return undefined;
    if (typeof content !== "string" || !content.trim() || CONTROL.test(content)) return undefined;
    const length = [...content].length;
    const max =
      expected === "user"
        ? MOBILE_QUICK_CHAT_LIMITS.maxMessageChars
        : MOBILE_QUICK_CHAT_LIMITS.maxReplyChars;
    if (length > max) return undefined;
    total += length;
    parsed.push({ role: expected, content });
  }
  if (total > MOBILE_QUICK_CHAT_LIMITS.maxTotalChars) return undefined;
  return { requestId, modelToken, messages: parsed };
}

async function readBody(body: AsyncIterable<Uint8Array | string>): Promise<string | "too_large"> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MOBILE_QUICK_CHAT_LIMITS.maxBodyBytes) return "too_large";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createMobileQuickChat(
  deps: {
    resolveTarget?: (cwd: string) => QuickChatTarget | undefined;
    complete?: QuickChatCompletion;
    /** Test seam: the per-process secret behind model tokens and request keys. */
    key?: Uint8Array;
    now?: () => number;
    timeoutMs?: number;
    dedupeTtlMs?: number;
  } = {},
) {
  const resolveTarget = deps.resolveTarget ?? nativeQuickChatTarget;
  const complete = deps.complete ?? nativeQuickChatCompletion;
  const key = deps.key ?? randomBytes(32);
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? MOBILE_QUICK_CHAT_LIMITS.timeoutMs;
  const ttlMs = deps.dedupeTtlMs ?? MOBILE_QUICK_CHAT_LIMITS.dedupeTtlMs;
  const digest = (domain: string, ...parts: string[]) =>
    createHmac("sha256", key)
      .update(domain)
      .update("\0")
      .update(parts.join("\0"))
      .digest("base64url")
      .slice(0, 22);
  /** Keyed by device, pairing session, workspace and request id: ids never cross principals. */
  const entries = new Map<string, Entry>();
  const running = new Map<string, number>();
  let total = 0;
  let disposed = false;
  /** One timer for the next finished entry to expire; no polling. */
  let expiry: ReturnType<typeof setTimeout> | undefined;

  const fail = (code: ErrorCode, retry: Retry, extra: Record<string, unknown> = {}): Reply => ({
    status: STATUS[code],
    body: { error: MESSAGES[code], code, retry, ...extra },
  });
  const unauthorized = (): Reply => ({ status: 401, body: { error: "连接已失效" } });

  function target(cwd: string): QuickChatTarget | undefined {
    try {
      const found = resolveTarget(cwd);
      return found && { ...found, label: cleanLabel(found.label) };
    } catch {
      return undefined;
    }
  }
  const modelOf = (found: QuickChatTarget, ctx: QuickChatContext) => ({
    label: found.label,
    token: digest("model", ctx.deviceId, ctx.cwd, found.connectionId, found.fingerprint),
  });

  function prune() {
    const at = now();
    for (const [id, entry] of entries)
      if (entry.settledAt !== undefined && at - entry.settledAt > ttlMs) entries.delete(id);
    for (const [id, entry] of entries) {
      if (entries.size <= MOBILE_QUICK_CHAT_LIMITS.dedupeEntries) break;
      if (entry.settledAt !== undefined) entries.delete(id);
    }
  }

  /** Finished text leaves memory after `ttlMs` even if no request comes. */
  function scheduleExpiry() {
    if (expiry) clearTimeout(expiry);
    expiry = undefined;
    if (disposed) return;
    let first: number | undefined;
    for (const entry of entries.values())
      if (entry.settledAt !== undefined && (first === undefined || entry.settledAt < first))
        first = entry.settledAt;
    if (first === undefined) return;
    expiry = setTimeout(
      () => {
        expiry = undefined;
        prune();
        scheduleExpiry();
      },
      Math.max(0, first + ttlMs - now()) + 1,
    );
    expiry.unref?.();
  }

  /**
   * Starts one model call. The entry's outcome is decided by whichever comes
   * first: the model, the time limit, the last waiter leaving or dispose; a
   * later answer or error is dropped. A provider that ignores abort may keep
   * working (and billing) after that; its concurrency slot stays taken until
   * it really ends, or at most one more time limit, so the number of calls
   * this process lets run at once stays bounded as long as providers honour
   * their own transport timeout.
   */
  function start(
    entry: Entry,
    found: QuickChatTarget,
    messages: QuickChatMessage[],
    cwd: string,
  ): Promise<Outcome> {
    const { signal } = entry.controller;
    let resolve!: (outcome: Outcome) => void;
    const promise = new Promise<Outcome>((done) => (resolve = done));
    let released = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      if (released) return;
      released = true;
      if (grace) clearTimeout(grace);
      total--;
      const left = (running.get(entry.deviceId) ?? 1) - 1;
      if (left > 0) running.set(entry.deviceId, left);
      else running.delete(entry.deviceId);
    };
    const timer = setTimeout(() => entry.controller.abort("timeout"), timeoutMs);
    timer.unref?.();
    const settle = (outcome: Outcome) => {
      if (entry.settledAt !== undefined) return;
      entry.settledAt = now();
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
      scheduleExpiry();
    };
    function onAbort() {
      settle({ kind: "failed", code: signal.reason === "timeout" ? "timeout" : "interrupted" });
      if (released) return;
      grace = setTimeout(release, timeoutMs);
      grace.unref?.();
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const finish = (result: Awaited<ReturnType<QuickChatCompletion>>): Outcome => {
      const raw = typeof result?.text === "string" ? result.text : "";
      // A reply always fits back into the history the phone may send next.
      const cleaned = raw.replace(CONTROL_ALL, "");
      const text = cleaned.trim();
      if (!text || (Array.isArray(result.toolCalls) && result.toolCalls.length))
        return { kind: "failed", code: "model_failed" };
      // The answer belongs to the model the phone displayed; a change meanwhile withholds it.
      const after = target(cwd);
      if (
        !after ||
        after.connectionId !== found.connectionId ||
        after.fingerprint !== found.fingerprint
      )
        return { kind: "failed", code: "model_changed" };
      const chars = [...text];
      const truncated =
        chars.length > MOBILE_QUICK_CHAT_LIMITS.maxReplyChars || result.stopReason === "length";
      return {
        kind: "ok",
        content: chars.slice(0, MOBILE_QUICK_CHAT_LIMITS.maxReplyChars).join(""),
        truncated,
        sanitized: cleaned !== raw,
      };
    };
    void (async () => {
      try {
        const result = await complete(
          found,
          {
            systemPrompt: SYSTEM_PROMPT,
            messages,
            maxTokens: MOBILE_QUICK_CHAT_LIMITS.maxReplyTokens,
          },
          signal,
        );
        if (!signal.aborted) settle(finish(result));
      } catch {
        if (!signal.aborted) settle({ kind: "failed", code: "model_failed" });
      } finally {
        release();
      }
    })();
    return promise;
  }

  async function join(
    entry: Entry,
    ctx: QuickChatContext,
    requestId: string,
    signal: AbortSignal | undefined,
    duplicate: boolean,
  ): Promise<Reply> {
    entry.waiters++;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      entry.waiters--;
      // Only the last waiter cancels; aborting settles the entry at once.
      if (!entry.waiters && entry.settledAt === undefined) entry.controller.abort("cancelled");
    };
    const outcome = await new Promise<Outcome | "gone">((resolve) => {
      if (signal?.aborted) return resolve("gone");
      const onAbort = () => resolve("gone");
      signal?.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then((value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      });
    });
    leave();
    if (outcome === "gone") return fail("interrupted", "new_request");
    if (!(await ctx.isAuthorized())) return unauthorized();
    if (outcome.kind === "failed") return fail(outcome.code, "new_request");
    return {
      status: 200,
      body: {
        schemaVersion: 1,
        requestId,
        reply: {
          content: outcome.content,
          ...(outcome.truncated && { truncated: true }),
          ...(outcome.sanitized && { sanitized: true }),
        },
        model: entry.model,
        ...(duplicate && { duplicate: true }),
      },
    };
  }

  async function post(request: QuickChatRequest, ctx: QuickChatContext): Promise<Reply> {
    if (disposed) return fail("model_unavailable", "same_request");
    const raw = await readBody(request.body);
    if (raw === "too_large") return fail("payload_too_large", "none");
    const input = parseBody(raw);
    if (!input) return fail("invalid_request", "none");
    if (!(await ctx.isAuthorized())) return unauthorized();
    prune();
    const id = digest("request", ctx.deviceId, ctx.sessionId, ctx.cwd, input.requestId);
    const requestDigest = createHash("sha256")
      .update(JSON.stringify([input.modelToken, input.messages]))
      .digest("hex");
    const existing = entries.get(id);
    if (existing)
      return existing.digest === requestDigest
        ? join(existing, ctx, input.requestId, request.signal, true)
        : fail("request_conflict", "none");
    if (disposed) return fail("model_unavailable", "same_request");
    const found = target(ctx.cwd);
    if (!found) return fail("model_unavailable", "same_request");
    const model = modelOf(found, ctx);
    if (model.token !== input.modelToken) return fail("model_changed", "same_request", { model });
    if (!(await ctx.isAuthorized())) return unauthorized();
    // Re-read after the await: a duplicate may have started meanwhile.
    const raced = entries.get(id);
    if (raced)
      return raced.digest === requestDigest
        ? join(raced, ctx, input.requestId, request.signal, true)
        : fail("request_conflict", "none");
    // Nothing is dispatched for a phone that already left or to a model that changed meanwhile.
    if (request.signal?.aborted) return fail("interrupted", "same_request");
    const current = target(ctx.cwd);
    if (!current) return fail("model_unavailable", "same_request");
    if (current.connectionId !== found.connectionId || current.fingerprint !== found.fingerprint)
      return fail("model_changed", "same_request", { model: modelOf(current, ctx) });
    if (
      disposed ||
      total >= TOTAL_CONCURRENCY ||
      (running.get(ctx.deviceId) ?? 0) >= PER_DEVICE_CONCURRENCY
    )
      return disposed ? fail("model_unavailable", "same_request") : fail("busy", "same_request");
    total++;
    running.set(ctx.deviceId, (running.get(ctx.deviceId) ?? 0) + 1);
    const entry: Entry = {
      digest: requestDigest,
      deviceId: ctx.deviceId,
      model,
      controller: new AbortController(),
      waiters: 0,
      promise: undefined as unknown as Promise<Outcome>,
    };
    entries.set(id, entry);
    prune();
    entry.promise = start(entry, found, input.messages, ctx.cwd);
    return join(entry, ctx, input.requestId, request.signal, false);
  }

  return {
    async respond(request: QuickChatRequest, ctx: QuickChatContext): Promise<Reply> {
      if (request.method === "GET") {
        if (!(await ctx.isAuthorized())) return unauthorized();
        const found = disposed ? undefined : target(ctx.cwd);
        const body = found
          ? {
              schemaVersion: 1,
              available: true,
              model: modelOf(found, ctx),
              limits: MOBILE_QUICK_CHAT_LIMITS,
            }
          : {
              schemaVersion: 1,
              available: false,
              reason: "model_unavailable",
              limits: MOBILE_QUICK_CHAT_LIMITS,
            };
        return { status: 200, body };
      }
      if (request.method === "POST") return post(request, ctx);
      return { status: 404, body: { error: "未找到此能力" } };
    },
    /** Remembered request ids (for tests and diagnostics). */
    retained: () => entries.size,
    /** Answers every waiter, forgets every result and refuses new calls. */
    dispose() {
      disposed = true;
      for (const entry of entries.values())
        if (entry.settledAt === undefined) entry.controller.abort("cancelled");
      entries.clear();
      if (expiry) clearTimeout(expiry);
      expiry = undefined;
    },
  };
}

/**
 * This workspace's default native text connection, exactly as configured:
 * `defaults.text`, or the first text connection when no default is set. A
 * configured but unusable choice is unavailable; it is never replaced.
 */
export function nativeQuickChatTarget(cwd: string): QuickChatTarget | undefined {
  try {
    const source = readConfiguredTextModelSource(cwd);
    const connections = (source.settings.modelConnections ?? []).filter(
      (connection) => connection.tag === "text",
    );
    const wanted =
      (source.settings as { defaults?: { text?: string } }).defaults?.text ?? connections[0]?.id;
    const connection = connections.find((item) => item.id === wanted);
    if (!wanted || !connection) return undefined;
    const snapshot = configuredTextModelSnapshot(wanted, source);
    const preset = source.catalog
      .find((item) => item.id === connection.catalogId)
      ?.modelPresets?.find((item) => item.value === connection.model);
    return {
      connectionId: wanted,
      label: preset?.label ?? connection.model,
      fingerprint: snapshot.fingerprint,
      llm: snapshot.llm,
    };
  } catch {
    return undefined;
  }
}

/**
 * One provider request, no tools, no retries. Billing hooks run as for other
 * hidden auxiliary calls; the optional model trace keeps metadata only.
 */
export const nativeQuickChatCompletion: QuickChatCompletion = async (found, input, signal) => {
  if (!found.llm) throw new Error("Quick chat target has no model configuration");
  const client = await createLLMClient(found.llm, {
    retryMaxAttempts: 1,
    timeout: MOBILE_QUICK_CHAT_LIMITS.timeoutMs,
  });
  signal.throwIfAborted();
  return withModelTraceContext(
    {
      storageDir: join(sessionsRoot(), ".model-traces"),
      sessionId: undefined,
      runId: undefined,
      parentSessionId: undefined,
      workspacePath: undefined,
      ephemeral: true,
      omitContent: true,
      source: "mobile-quick-chat",
      purpose: "quick_chat",
    },
    () =>
      client.createMessage({
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        tools: [],
        reasoning: { mode: "off" },
        maxTokens: input.maxTokens,
        signal,
        requestVisible: false,
      }),
  );
};
