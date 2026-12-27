import { localizedPanelTitle } from "./panel-title.js";
import { workbenchText, type WorkbenchMessage } from "./workbench-i18n.js";
import { localDeadline } from "../src/remote-deadline.js";
import React from "react";
import type { ManagedPanel } from "../src/panels.js";
import { api, ApiError } from "./auth.js";
import { apiUrl, getApiWorkspace, getApiProject } from "./api-context.js";
import { connectPanelRuntime, type PanelRuntimeEvent } from "./panel-runtime-connection.js";
import { PanelAudioDialog, type PanelAudioRequest } from "./PanelAudioDialog.js";
import { PanelVideoDialog, type PanelVideoRequest } from "./PanelVideoDialog.js";
import {
  PanelDirectoryPicker,
  directoryToken,
  validDirectoryDescription,
  type PanelDirectoryDescription,
  type PanelDirectoryRequest,
} from "./PanelDirectoryPicker.js";
import {
  PanelConfirmationSections,
  validConfirmationSections,
  type PanelConfirmationSection,
} from "./PanelConfirmationSections.js";
import { CopyDownloadLink } from "./CopyDownloadLink.js";
import { panelVideoCapabilities } from "./panel-video-capture.js";
import { panelVideoOptions } from "../src/panels.js";
import { useRefusedAddress } from "./useRefusedAddress.js";
import { currentResolvedTheme, THEME_CHANGE_EVENT } from "./theme.js";
import { useWebsiteLanguage, websiteLocale } from "./website-language.js";
import "./panel-host.css";

const ROOT = "/api/v1/panels/runtime";
const PHONE_UNAVAILABLE_METHODS = new Set([
  "external.open",
  "resources.recordAudio",
  "resources.recordVideo",
  "resources.recordVideo.capabilities",
]);
interface PreparedPanel {
  instanceId: string;
  src: string;
  expiresAt: number;
  serverTime?: number;
  context: Record<string, unknown>;
  limitations: string[];
}
type PanelEffect =
  | { effect: "agent.submitPrompt"; prompt: string; sessionId: string }
  | { effect: "external.open"; url: string }
  | {
      effect: "host.confirm";
      requestId: string;
      title: string;
      body: string;
      /** The operation section by section; an older host only sends `body`. */
      sections?: PanelConfirmationSection[];
      expiresAt: number;
      directoryPicker?: PanelDirectoryDescription;
    };
interface ResourcePreview {
  name: string;
  url: string;
  downloadUrl: string;
  kind: "video" | "audio" | "image" | "file";
}
interface Confirmation {
  effect: PanelEffect;
  finish: (approved: boolean, token?: string) => void;
  cancel: () => void;
  directory?: PanelDirectoryRequest;
}
export interface PanelHostProps {
  panel: ManagedPanel;
  sessionId?: string;
  busy: boolean;
  locale?: "zh-CN" | "en-US";
  embeddedOnPhone?: boolean;
  /** A retained guest keeps running while its workbench page is hidden. */
  active?: boolean;
  onClose: () => void;
  onAuthLost: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** Opaque, instance-local preview key; never persist a resource URL in history. */
  previewKey?: string | null;
  onPreviewOpen?: (key: string) => void;
  onPreviewClose?: () => void;
  onPreviewUnavailable?: () => void;
  onSubmitPrompt: (input: {
    prompt: string;
    sessionId: string;
    modelTraceSource: string;
  }) => Promise<{ accepted: true }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function safeExternalUrl(value: unknown): string | undefined {
  try {
    if (typeof value !== "string" || value.length > 2048) return;
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    /* The parent rejects malformed effect payloads. */
  }
}
function safeDirectoryUrl(value: unknown, instanceId: string): value is string {
  const prefix = `${ROOT}/${instanceId}/directory/`;
  return (
    typeof value === "string" &&
    value.startsWith(prefix) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value.slice(prefix.length),
    )
  );
}
function resourcePreview(
  value: unknown,
  instanceId: string,
  assetId: unknown,
): Omit<ResourcePreview, "downloadUrl"> | undefined {
  if (!isRecord(value) || value.effect !== "resources.open" || !isRecord(value.asset)) return;
  const asset = value.asset;
  if (
    typeof asset.id !== "string" ||
    !/^(?:asset|external)-[a-f0-9]{64}$/.test(asset.id) ||
    asset.id !== assetId ||
    value.url !== `${ROOT}/${instanceId}/resources/${asset.id}` ||
    typeof asset.name !== "string" ||
    !asset.name ||
    asset.name.length > 1024 ||
    typeof asset.mimeType !== "string" ||
    !Number.isSafeInteger(asset.bytes) ||
    Number(asset.bytes) < 0
  )
    return;
  const kind = ["video/mp4", "video/webm", "video/ogg", "video/quicktime"].includes(asset.mimeType)
    ? "video"
    : [
          "audio/mpeg",
          "audio/mp4",
          "audio/ogg",
          "audio/wav",
          "audio/webm",
          "audio/flac",
          "audio/aac",
        ].includes(asset.mimeType)
      ? "audio"
      : ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"].includes(
            asset.mimeType,
          )
        ? "image"
        : "file";
  return { name: asset.name, url: value.url as string, kind };
}
function safeAssetPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\/api\/v1\/panel-assets\/[A-Za-z0-9_-]{20,128}\/[A-Za-z0-9_%./-]+$/.test(value)
  )
    return false;
  try {
    return value
      .split("/")
      .slice(5)
      .every((part) => {
        const decoded = decodeURIComponent(part);
        return !!decoded && !decoded.startsWith(".") && !/[\\/:\u0000-\u001f\u007f]/.test(decoded);
      });
  } catch {
    return false;
  }
}
function validPrepared(value: unknown): value is PreparedPanel {
  if (!isRecord(value)) return false;
  return (
    typeof value.instanceId === "string" &&
    /^[A-Za-z0-9_-]{20,128}$/.test(value.instanceId) &&
    safeAssetPath(value.src) &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt) &&
    isRecord(value.context) &&
    Array.isArray(value.limitations) &&
    value.limitations.every((item) => typeof item === "string")
  );
}

/** The iframe is untrusted. Only the authenticated parent can reach host APIs. */
function subscribePanelTheme(change: () => void) {
  const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  scheme?.addEventListener?.("change", change);
  window.addEventListener(THEME_CHANGE_EVENT, change);
  return () => {
    scheme?.removeEventListener?.("change", change);
    window.removeEventListener(THEME_CHANGE_EVENT, change);
  };
}

function panelAppearance() {
  return { theme: currentResolvedTheme(), locale: websiteLocale() };
}

export function PanelHost({
  panel,
  sessionId,
  busy,
  locale = "zh-CN",
  embeddedOnPhone = false,
  active = true,
  onClose,
  onAuthLost,
  onDirtyChange,
  onSubmitPrompt,
  previewKey,
  onPreviewOpen,
  onPreviewClose,
  onPreviewUnavailable,
}: PanelHostProps) {
  const language = useWebsiteLanguage();
  // The phone app passes its own language; elsewhere the website language applies.
  const panelLocale = embeddedOnPhone ? locale : language === "en" ? "en-US" : "zh-CN";
  const panelLanguage = panelLocale === "en-US" ? "en" : "zh";
  const theme = React.useSyncExternalStore(
    subscribePanelTheme,
    currentResolvedTheme,
    currentResolvedTheme,
  );
  const frame = React.useRef<HTMLIFrameElement>(null);
  const [prepared, setPrepared] = React.useState<PreparedPanel>();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [confirmationNotice, setConfirmationNotice] = React.useState("");
  const [directory, setDirectory] = React.useState<{ path: string; url?: string }>();
  const [preview, setPreview] = React.useState<ResourcePreview>();
  const previews = React.useRef(new Map<string, ResourcePreview>());
  const previewSequence = React.useRef(0);
  const previewNavigation = React.useRef({ onPreviewOpen, onPreviewClose, active });
  previewNavigation.current = { onPreviewOpen, onPreviewClose, active };
  const pendingPreview = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (previewKey !== undefined) {
      setPreview(previewKey ? previews.current.get(previewKey) : undefined);
      setPreviewError(false);
      if (previewKey && !previews.current.has(previewKey)) onPreviewUnavailable?.();
    }
  }, [previewKey]);
  React.useEffect(() => {
    if (!active || !pendingPreview.current) return;
    const key = pendingPreview.current;
    pendingPreview.current = undefined;
    previewNavigation.current.onPreviewOpen?.(key);
  }, [active]);
  const [previewError, setPreviewError] = React.useState(false);
  const previewElement = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    if (preview && active) {
      previewElement.current?.focus();
      previewElement.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [preview, active]);
  const [connectionStatus, setConnectionStatus] = React.useState("");
  const [confirmationError, setConfirmationError] = React.useState("");
  const [confirmation, setConfirmation] = React.useState<Confirmation>();
  const [audioRequest, setAudioRequest] = React.useState<PanelAudioRequest>();
  const activeAudio = React.useRef<PanelAudioRequest | PanelVideoRequest | undefined>(undefined);
  const [videoRequest, setVideoRequest] = React.useState<PanelVideoRequest>();
  const [confirming, setConfirming] = React.useState(false);
  const [reload, setReload] = React.useState(0);
  const callbacks = React.useRef({ onClose, onAuthLost, onDirtyChange, onSubmitPrompt, busy });
  callbacks.current = { onClose, onAuthLost, onDirtyChange, onSubmitPrompt, busy };
  const translate = (key: WorkbenchMessage) => workbenchText(panelLanguage, key);
  // The effect below outlives a change of language.
  const say = React.useRef(translate);
  say.current = translate;
  const authReported = React.useRef(false);
  const activeConfirmation = React.useRef<Confirmation | undefined>(undefined);
  const frameLifecycle = React.useRef<{ loaded: () => void } | undefined>(undefined);
  const confirmationElement = React.useRef<HTMLElement>(null);

  React.useEffect(() => {
    callbacks.current.onDirtyChange?.(
      !!confirmation || confirming || !!audioRequest || !!videoRequest,
    );
    if (confirmation && active) {
      confirmationElement.current?.focus();
      confirmationElement.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [confirmation, confirming, audioRequest, videoRequest, active]);

  React.useEffect(() => {
    const workspace = getApiWorkspace() ?? "";
    const projectId = getApiProject();
    const scope = { workspace, grant: undefined as PreparedPanel | undefined };
    const prepareController = new AbortController();
    const calls = new Set<AbortController>();
    const seen = new Set<string>();
    let disposed = false;
    let connection: ReturnType<typeof connectPanelRuntime> | undefined;
    const queuedEvents: PanelRuntimeEvent[] = [];
    const queuedConfirmations: Array<Extract<PanelEffect, { effect: "host.confirm" }>> = [];
    const confirmationIds = new Set<string>();
    const pendingTools = new Set<string>();
    let handshakeTimeout: ReturnType<typeof setTimeout> | undefined;
    let closeRequested = false;
    let submissionActive = false;
    let loaded = false;
    let bridgeReady = false;
    const flushEvents = () => {
      const child = frame.current?.contentWindow;
      if (disposed || !scope.grant || !child || !bridgeReady) return;
      for (const event of queuedEvents.splice(0)) {
        if (
          event.event === "tools.invoke" &&
          isRecord(event.payload) &&
          typeof event.payload.requestId === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(event.payload.requestId)
        )
          pendingTools.add(event.payload.requestId);
        child.postMessage(
          {
            type: "codeshell-panel:event",
            instanceId: scope.grant.instanceId,
            event: event.event,
            payload:
              event.event === "context.changed" && isRecord(event.payload)
                ? contextual(event.payload)
                : event.payload,
          },
          "*",
        );
      }
    };
    const ready = () => {
      if (disposed || !loaded || !bridgeReady || !scope.grant) return;
      if (handshakeTimeout) clearTimeout(handshakeTimeout);
      setLoading(false);
      flushEvents();
    };
    const lifecycle = {
      loaded: () => {
        loaded = true;
        ready();
      },
    };
    frameLifecycle.current = lifecycle;
    setPrepared(undefined);
    setLoading(true);
    setError("");
    setNotice("");
    setConfirmationNotice("");
    setDirectory(undefined);
    previews.current.clear();
    pendingPreview.current = undefined;
    setPreview(undefined);
    setPreviewError(false);
    setConnectionStatus("");
    setConfirmationError("");
    setConfirmation(undefined);
    setConfirming(false);
    setAudioRequest(undefined);
    setVideoRequest(undefined);

    const closeGrant = (grant: PreparedPanel) => {
      if (closeRequested) return;
      closeRequested = true;
      void api(apiUrl(`${ROOT}/${encodeURIComponent(grant.instanceId)}`, workspace, projectId), {
        method: "DELETE",
        keepalive: true,
      }).catch(() => {});
    };
    const report = (cause: unknown) => {
      if (disposed) return;
      if (cause instanceof ApiError && cause.status === 401 && !authReported.current) {
        authReported.current = true;
        callbacks.current.onAuthLost();
      }
      setError(cause instanceof Error ? cause.message : "面板连接失败，请重新打开。");
    };
    const terminate = (cause: Error) => {
      if (disposed || !scope.grant) return;
      const grant = scope.grant;
      scope.grant = undefined;
      connection?.stop();
      activeConfirmation.current?.cancel();
      queuedConfirmations.length = 0;
      queuedEvents.length = 0;
      closeGrant(grant);
      for (const call of calls) call.abort();
      if (handshakeTimeout) clearTimeout(handshakeTimeout);
      setPrepared(undefined);
      setDirectory(undefined);
      previews.current.clear();
      pendingPreview.current = undefined;
      setPreview(undefined);
      setLoading(false);
      setConfirming(false);
      setConnectionStatus("");
      report(cause);
    };
    const contextual = (context: Record<string, unknown>) => {
      const capture = panelVideoCapabilities();
      return {
        ...context,
        ...panelAppearance(),
        ...(Array.isArray(context.availableMethods)
          ? {
              availableMethods: context.availableMethods.filter(
                (method) =>
                  !(embeddedOnPhone && PHONE_UNAVAILABLE_METHODS.has(method)) &&
                  (method !== "resources.recordVideo" || capture.camera || capture.screen),
              ),
            }
          : {}),
        ...(typeof context.sessionId === "string" ? { busy: callbacks.current.busy } : {}),
      };
    };
    const reply = (
      source: WindowProxy,
      requestId: string,
      result?: unknown,
      failure?: string,
      details?: { code?: string; retryAfterMs?: number },
    ) => {
      if (disposed || !scope.grant || source !== frame.current?.contentWindow) return;
      source.postMessage(
        {
          type: "codeshell-panel:response",
          instanceId: scope.grant.instanceId,
          requestId,
          ...(failure
            ? {
                error: failure,
                ...(details?.code ? { code: details.code } : {}),
                ...(details?.retryAfterMs !== undefined
                  ? { retryAfterMs: details.retryAfterMs }
                  : {}),
              }
            : { result }),
        },
        "*",
      );
    };
    const showNextHostConfirmation = () => {
      if (
        disposed ||
        !scope.grant ||
        activeConfirmation.current ||
        activeAudio.current ||
        submissionActive
      )
        return;
      const effect = queuedConfirmations.shift();
      if (!effect) return;
      if (effect.expiresAt <= Date.now()) {
        showNextHostConfirmation();
        return;
      }
      let sending = false;
      const pending: Confirmation = {
        effect,
        cancel: () => {
          if (activeConfirmation.current !== pending) return;
          clearTimeout(timer);
          activeConfirmation.current = undefined;
          if (!disposed) {
            setConfirmation(undefined);
            setConfirmationError("");
            setConfirming(false);
          }
        },
        finish: (allowed, selectedToken) => {
          if (disposed || !scope.grant || activeConfirmation.current !== pending || sending) return;
          if (allowed && effect.directoryPicker && !directoryToken(selectedToken)) return;
          sending = true;
          setConfirming(true);
          setConfirmationError("");
          const controller = new AbortController();
          calls.add(controller);
          const timeout = setTimeout(() => controller.abort(), 8_000);
          void api<{ allowed?: boolean }>(
            apiUrl(`${ROOT}/${scope.grant.instanceId}/confirm`, workspace, projectId),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                requestId: effect.requestId,
                allowed,
                ...(allowed && effect.directoryPicker ? { directoryToken: selectedToken } : {}),
              }),
              signal: controller.signal,
            },
          )
            .then((result) => {
              if (disposed || activeConfirmation.current !== pending) return;
              if (typeof result.allowed !== "boolean") throw new Error("确认响应无效。");
              if (allowed && result.allowed === false)
                setConfirmationNotice(say.current("panelConfirmLapsed"));
              if (!allowed && result.allowed === true)
                setConfirmationNotice(say.current("panelConfirmApprovedBefore"));
              pending.cancel();
              showNextHostConfirmation();
            })
            .catch((cause) => {
              if (disposed || activeConfirmation.current !== pending) return;
              if (cause instanceof ApiError && [401, 403, 410].includes(cause.status)) {
                terminate(cause);
                return;
              }
              if (cause instanceof ApiError && cause.status === 409) {
                pending.cancel();
                setConfirmationNotice(say.current("panelConfirmInvalid"));
                showNextHostConfirmation();
                return;
              }
              setConfirmationError(say.current("panelConfirmUnanswered"));
            })
            .finally(() => {
              clearTimeout(timeout);
              calls.delete(controller);
              sending = false;
              if (!disposed && activeConfirmation.current === pending) setConfirming(false);
            });
        },
      };
      if (effect.directoryPicker) {
        const instanceId = scope.grant.instanceId;
        pending.directory = {
          requestId: effect.requestId,
          title: effect.title.trim() || "选择项目目录",
          description: effect.directoryPicker,
          finish: pending.finish,
          list: async (token, signal) => {
            if (
              disposed ||
              scope.grant?.instanceId !== instanceId ||
              activeConfirmation.current !== pending ||
              !directoryToken(token) ||
              signal.aborted
            )
              throw new Error("目录选择已结束。");
            const controller = new AbortController();
            calls.add(controller);
            const abort = () => controller.abort();
            signal.addEventListener("abort", abort, { once: true });
            const timeout = setTimeout(abort, 8_000);
            try {
              const result = await api<unknown>(
                apiUrl(`${ROOT}/${instanceId}/directory-picker`, workspace, projectId),
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ requestId: effect.requestId, directoryToken: token }),
                  signal: controller.signal,
                },
              );
              if (disposed || activeConfirmation.current !== pending || controller.signal.aborted)
                throw new Error("目录选择已结束。");
              return result;
            } catch (cause) {
              if (
                !disposed &&
                activeConfirmation.current === pending &&
                cause instanceof ApiError &&
                [401, 403, 410].includes(cause.status)
              )
                terminate(cause);
              throw cause;
            } finally {
              clearTimeout(timeout);
              signal.removeEventListener("abort", abort);
              calls.delete(controller);
            }
          },
        };
      }
      const timer = setTimeout(() => {
        pending.cancel();
        if (!disposed && scope.grant) {
          setConfirmationNotice(say.current("panelConfirmTimedOut"));
          showNextHostConfirmation();
        }
      }, effect.expiresAt - Date.now());
      activeConfirmation.current = pending;
      setConfirmation(pending);
      setConfirmationError("");
      setConfirmationNotice("");
    };
    const receiveEvents = (events: PanelRuntimeEvent[]) => {
      for (const event of events) {
        if (event.event !== "host.confirm") {
          queuedEvents.push(event);
          continue;
        }
        const payload = event.payload;
        if (
          !isRecord(payload) ||
          typeof payload.requestId !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(payload.requestId) ||
          typeof payload.title !== "string" ||
          payload.title.length > 500 ||
          typeof payload.body !== "string" ||
          payload.body.length > 30_000 ||
          (payload.sections !== undefined && !validConfirmationSections(payload.sections)) ||
          (payload.directoryPicker !== undefined &&
            (!validDirectoryDescription(payload.directoryPicker) ||
              !Number.isSafeInteger(payload.expiresAt) ||
              Number(payload.expiresAt) <= 0))
        )
          throw new Error("面板操作确认格式无效。");
        if (!confirmationIds.has(payload.requestId)) {
          confirmationIds.add(payload.requestId);
          queuedConfirmations.push({
            effect: "host.confirm",
            requestId: payload.requestId,
            title: payload.title,
            body: payload.body,
            ...(payload.sections
              ? { sections: payload.sections as PanelConfirmationSection[] }
              : {}),
            expiresAt: payload.directoryPicker
              ? Math.min(Number(payload.expiresAt), Date.now() + 5 * 60_000)
              : Date.now() + 50_000,
            ...(payload.directoryPicker
              ? { directoryPicker: payload.directoryPicker as PanelDirectoryDescription }
              : {}),
          });
        }
      }
      if (queuedEvents.length > 2048 || queuedConfirmations.length > 32) {
        terminate(new Error("面板状态积压过多，请重新打开面板。"));
        return;
      }
      showNextHostConfirmation();
      flushEvents();
    };
    const confirm = (effect: Exclude<PanelEffect, { effect: "host.confirm" }>): Promise<boolean> =>
      new Promise((resolve) => {
        if (activeConfirmation.current || activeAudio.current || submissionActive) {
          resolve(false);
          return;
        }
        const pending: Confirmation = {
          effect,
          finish: (approved) => {
            if (activeConfirmation.current !== pending) return;
            clearTimeout(timer);
            activeConfirmation.current = undefined;
            if (!disposed) setConfirmation(undefined);
            resolve(approved);
            queueMicrotask(showNextHostConfirmation);
          },
          cancel: () => pending.finish(false),
        };
        const timer = setTimeout(() => pending.finish(false), 55_000);
        activeConfirmation.current = pending;
        setConfirmation(pending);
      });
    const handle = async (event: MessageEvent) => {
      const child = frame.current?.contentWindow;
      const grant = scope.grant;
      const data = event.data;
      if (
        disposed ||
        !child ||
        event.source !== child ||
        event.origin !== "null" ||
        !grant ||
        !isRecord(data) ||
        data.instanceId !== grant.instanceId
      )
        return;
      if (data.type === "codeshell-panel:ready") {
        bridgeReady = true;
        ready();
        return;
      }
      if (data.type === "codeshell-panel:tool-result") {
        if (
          typeof data.requestId !== "string" ||
          !pendingTools.has(data.requestId) ||
          calls.size >= 32
        )
          return;
        let payload: string;
        try {
          payload = JSON.stringify({
            requestId: data.requestId,
            ...(typeof data.error === "string" ? { error: data.error } : { result: data.result }),
          });
          if (new TextEncoder().encode(payload).length > 512 * 1024) return;
        } catch {
          return;
        }
        pendingTools.delete(data.requestId);
        const controller = new AbortController();
        calls.add(controller);
        const timeout = setTimeout(() => controller.abort(), 8_000);
        try {
          await api(apiUrl(`${ROOT}/${grant.instanceId}/tool-results`, workspace, projectId), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload,
            signal: controller.signal,
          });
        } catch (cause) {
          if (!disposed && scope.grant) {
            if (cause instanceof ApiError && [401, 410].includes(cause.status)) terminate(cause);
            else setNotice("面板工具结果未能送达，请在对话中重新发起操作。");
          }
        } finally {
          clearTimeout(timeout);
          calls.delete(controller);
        }
        return;
      }
      if (
        data.type !== "codeshell-panel:call" ||
        typeof data.requestId !== "string" ||
        !/^[A-Za-z0-9_-]{1,80}$/.test(data.requestId)
      )
        return;
      const requestId = data.requestId;
      if (seen.has(requestId)) {
        reply(child, requestId, undefined, "此请求已经处理，请重新发起。");
        return;
      }
      if (seen.size >= 8192 || calls.size >= 32) {
        reply(child, requestId, undefined, "面板请求过于频繁，请稍后重试。");
        return;
      }
      seen.add(requestId);
      if (typeof data.method !== "string" || !/^[A-Za-z][A-Za-z0-9.]{0,63}$/.test(data.method)) {
        reply(child, requestId, undefined, "面板方法无效。");
        return;
      }
      if (embeddedOnPhone && PHONE_UNAVAILABLE_METHODS.has(data.method)) {
        reply(
          child,
          requestId,
          undefined,
          panelLocale === "en-US"
            ? "This operation is unavailable in the phone Panel view."
            : "手机面板不支持此操作。",
        );
        return;
      }
      let payload: string;
      try {
        payload = JSON.stringify({ method: data.method, params: data.params });
        if (new TextEncoder().encode(payload).length > 3 * 1024 * 1024)
          throw new Error("too large");
      } catch {
        reply(child, requestId, undefined, "面板请求内容过大或格式无效。");
        return;
      }
      const controller = new AbortController();
      let submitting = false;
      calls.add(controller);
      try {
        const result = await api<unknown>(
          apiUrl(`${ROOT}/${grant.instanceId}/call`, workspace, projectId),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload,
            signal: controller.signal,
          },
        );
        if (disposed || controller.signal.aborted) return;
        if (data.method === "context.get") {
          bridgeReady = true;
          ready();
        }
        if (data.method === "external.open") {
          const url =
            isRecord(result) && result.effect === data.method
              ? safeExternalUrl(result.url)
              : undefined;
          if (!url) throw new Error("面板返回的外部链接无效。");
          if (!(await confirm({ effect: "external.open", url })))
            throw new Error(say.current("panelLinkDeclined"));
          reply(child, requestId, { opened: true });
        } else if (data.method === "agent.submitPrompt") {
          if (
            !sessionId ||
            !isRecord(result) ||
            result.effect !== data.method ||
            typeof result.prompt !== "string" ||
            !result.prompt.trim() ||
            result.prompt.length > 20000 ||
            result.sessionId !== sessionId
          )
            throw new Error("面板任务与当前对话不匹配，请重新打开面板。");
          if (!(await confirm({ effect: "agent.submitPrompt", prompt: result.prompt, sessionId })))
            throw new Error(say.current("panelTaskDeclined"));
          if (disposed || controller.signal.aborted) return;
          submitting = true;
          submissionActive = true;
          setConfirming(true);
          const accepted = await callbacks.current.onSubmitPrompt({
            prompt: result.prompt,
            sessionId,
            modelTraceSource: `panel:${panel.id}`,
          });
          if (disposed || controller.signal.aborted) return;
          setNotice("面板任务已提交到当前对话，可切换到对话查看进度。");
          reply(child, requestId, accepted);
        } else if (data.method === "resources.recordVideo.capabilities") {
          if (!isRecord(result) || result.effect !== data.method)
            throw new Error("视频录制能力响应无效。");
          reply(child, requestId, panelVideoCapabilities());
        } else if (
          data.method === "resources.recordAudio" ||
          data.method === "resources.recordVideo"
        ) {
          const video = data.method === "resources.recordVideo";
          if (!isRecord(result) || result.effect !== data.method) throw new Error("录制请求无效。");
          const videoOptions = video
            ? panelVideoOptions(
                Object.fromEntries(Object.entries(result).filter(([key]) => key !== "effect")),
              )
            : undefined;
          if (videoOptions) {
            const available = panelVideoCapabilities();
            if (
              !available[videoOptions.source] ||
              (videoOptions.microphone && !available.microphone)
            )
              throw new Error("当前浏览器不支持所选视频录制方式，请检查安全连接和设备支持。");
          }
          if (
            !video &&
            (!isRecord(result) ||
              result.effect !== data.method ||
              !Number.isInteger(result.maxDurationSeconds) ||
              Number(result.maxDurationSeconds) < 1 ||
              Number(result.maxDurationSeconds) > 600 ||
              !Number.isInteger(result.maxBytes) ||
              Number(result.maxBytes) < 1 ||
              Number(result.maxBytes) > 25 * 1024 * 1024)
          )
            throw new Error("录音请求无效。");
          if (activeAudio.current || activeConfirmation.current || submissionActive)
            throw new Error("请先完成当前的录制或确认操作。");
          const captured = await new Promise<unknown>((resolve, reject) => {
            let settled = false;
            const finish = (value: unknown, failure?: Error) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", abort);
              if (activeAudio.current === pending) {
                activeAudio.current = undefined;
                if (!disposed) {
                  setAudioRequest(undefined);
                  setVideoRequest(undefined);
                }
              }
              if (failure) reject(failure);
              else resolve(value);
              showNextHostConfirmation();
            };
            const abort = () => finish(undefined, new Error("录制已关闭或授权已结束。"));
            const timer = setTimeout(
              () => finish(undefined, new Error("录制操作已超时，请重新打开。")),
              25 * 60_000,
            );
            const pending: PanelAudioRequest | PanelVideoRequest = {
              signal: controller.signal,
              maxDurationSeconds: Number(result.maxDurationSeconds),
              maxBytes: Number(result.maxBytes),
              ...(videoOptions
                ? {
                    ...videoOptions,
                    transferBudget:
                      isRecord(grant.context.capabilities) &&
                      isRecord(grant.context.capabilities.bridge)
                        ? (grant.context.capabilities
                            .bridge as unknown as PanelVideoRequest["transferBudget"])
                        : undefined,
                  }
                : {}),
              call: async (method, params, operationSignal) => {
                const signal = operationSignal
                  ? AbortSignal.any([controller.signal, operationSignal])
                  : controller.signal;
                signal.throwIfAborted();
                if (disposed || scope.grant !== grant) throw new Error("当前项目授权已结束。");
                try {
                  const value = await api<unknown>(
                    apiUrl(`${ROOT}/${grant.instanceId}/call`, workspace, projectId),
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ method, params }),
                      signal,
                    },
                  );
                  signal.throwIfAborted();
                  if (disposed || scope.grant !== grant) throw new Error("当前项目授权已结束。");
                  return value;
                } catch (cause) {
                  if (cause instanceof ApiError && [401, 403, 410].includes(cause.status))
                    terminate(cause);
                  throw cause;
                }
              },
              finish,
            };
            activeAudio.current = pending;
            controller.signal.addEventListener("abort", abort, { once: true });
            if (video) setVideoRequest(pending as PanelVideoRequest);
            else setAudioRequest(pending);
          });
          reply(child, requestId, captured);
        } else if (data.method === "resources.open") {
          setPreview(undefined);
          setPreviewError(false);
          const resource = resourcePreview(
            result,
            grant.instanceId,
            isRecord(data.params) ? data.params.assetId : undefined,
          );
          if (!resource) throw new Error("面板文件预览链接无效，请重新打开文件。");
          const nextPreview = {
            ...resource,
            url: apiUrl(resource.url, workspace, projectId),
            downloadUrl: apiUrl(`${resource.url}?download=1`, workspace, projectId),
          };
          const key = `${grant.instanceId}:${++previewSequence.current}`;
          previews.current.set(key, nextPreview);
          if (previews.current.size > 20)
            previews.current.delete(previews.current.keys().next().value!);
          setPreview(nextPreview);
          if (previewNavigation.current.active) previewNavigation.current.onPreviewOpen?.(key);
          else pendingPreview.current = key;
          reply(child, requestId, { opened: true });
        } else if (data.method === "filesystem.openDirectory") {
          setDirectory(undefined);
          if (!isRecord(result) || result.effect !== data.method || typeof result.path !== "string")
            throw new Error("面板目录信息无效。");
          if (result.url !== undefined && !safeDirectoryUrl(result.url, grant.instanceId))
            throw new Error("面板目录链接无效，请重新打开目录。");
          setDirectory({
            path: result.path,
            ...(typeof result.url === "string"
              ? { url: apiUrl(result.url, workspace, projectId) }
              : {}),
          });
          reply(child, requestId, { opened: false, path: result.path });
        } else if (data.method === "notifications.send") {
          if (
            !isRecord(result) ||
            result.effect !== data.method ||
            typeof result.title !== "string" ||
            result.title.length > 160 ||
            typeof result.body !== "string" ||
            result.body.length > 2000
          )
            throw new Error("面板通知格式无效。");
          setNotice(`${result.title}${result.body ? `：${result.body}` : ""}`);
          reply(child, requestId, { sent: true });
        } else
          reply(
            child,
            requestId,
            data.method === "context.get" && isRecord(result) ? contextual(result) : result,
          );
      } catch (cause) {
        if (!disposed && !controller.signal.aborted) {
          if (cause instanceof ApiError && [401, 410].includes(cause.status)) terminate(cause);
          if (data.method === "agent.submitPrompt" || data.method === "external.open")
            setNotice(cause instanceof Error ? cause.message : "面板操作未完成。");
          reply(
            child,
            requestId,
            undefined,
            cause instanceof Error ? cause.message : "面板请求失败。",
            cause instanceof ApiError
              ? { code: cause.code, retryAfterMs: cause.retryAfterMs }
              : undefined,
          );
        }
      } finally {
        calls.delete(controller);
        if (submitting) {
          submissionActive = false;
          if (!disposed) setConfirming(false);
          showNextHostConfirmation();
        }
      }
    };
    const listener = (event: MessageEvent) => {
      void handle(event);
    };
    window.addEventListener("message", listener);
    const resume = () => connection?.refresh();
    const visibility = () => {
      if (document.visibilityState === "visible") resume();
    };
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", visibility);
    void api<unknown>(apiUrl(`${ROOT}/prepare`, workspace, projectId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appId: panel.id,
        revision: panel.revision,
        ...(sessionId ? { sessionId } : {}),
        ...panelAppearance(),
        locale: panelLocale,
      }),
      signal: prepareController.signal,
    })
      .then((raw) => {
        if (!validPrepared(raw)) throw new Error("面板启动信息无效，请刷新面板列表后重试。");
        const value = { ...raw, expiresAt: localDeadline(raw.expiresAt, raw.serverTime) };
        if (disposed || prepareController.signal.aborted) {
          closeGrant(value);
          return;
        }
        if (value.expiresAt <= Date.now()) {
          closeGrant(value);
          throw new Error("面板授权已过期，请重新打开。");
        }
        scope.grant = value;
        setPrepared({
          ...value,
          context: contextual(value.context),
          src: apiUrl(value.src, workspace, projectId),
        });
        handshakeTimeout = setTimeout(() => {
          terminate(
            new Error(
              "面板未能完成加载，请重新打开。若仍无法加载，可检查面板文件或使用桌面客户端。",
            ),
          );
        }, 45_000);
        connection = connectPanelRuntime({
          instanceId: value.instanceId,
          expiresAt: value.expiresAt,
          workspace,
          projectId,
          onEvents: receiveEvents,
          onTerminal: terminate,
          onStatus: setConnectionStatus,
        });
      })
      .catch((cause) => {
        if (!disposed && !prepareController.signal.aborted) {
          setLoading(false);
          report(cause);
        }
      });
    return () => {
      disposed = true;
      previews.current.clear();
      pendingPreview.current = undefined;
      activeConfirmation.current?.cancel();
      window.removeEventListener("message", listener);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", visibility);
      connection?.stop();
      prepareController.abort();
      for (const call of calls) call.abort();
      if (handshakeTimeout) clearTimeout(handshakeTimeout);
      if (scope.grant) closeGrant(scope.grant);
      callbacks.current.onDirtyChange?.(false);
      if (frameLifecycle.current === lifecycle) frameLifecycle.current = undefined;
    };
  }, [panel.id, panel.revision, sessionId, reload, locale, embeddedOnPhone]);

  React.useEffect(() => {
    if (!prepared || !frame.current?.contentWindow) return;
    frame.current.contentWindow.postMessage(
      {
        type: "codeshell-panel:event",
        instanceId: prepared.instanceId,
        event: "context.changed",
        payload: {
          ...prepared.context,
          theme,
          locale: panelLocale,
          ...(typeof prepared.context.sessionId === "string" ? { busy } : {}),
        },
      },
      "*",
    );
  }, [busy, prepared, panelLocale, theme]);

  // Some browsers leave their own error page in the frame, so say what happened.
  useRefusedAddress(frame, active, () => setNotice(translate("panelAddressRefused")));

  return (
    <section
      className={`panel-host${confirmation?.directory ? " panel-host-picking" : ""}${
        preview || confirmation || audioRequest || videoRequest ? " panel-host-overlaying" : ""
      }`}
    >
      <header className="panel-host-heading">
        <div>
          <h1>{localizedPanelTitle(panel.title, panelLocale === "en-US" ? "en" : "zh")}</h1>
          <p>
            v{panel.version} ·{" "}
            {panelLocale === "en-US" ? "Runs in this workspace" : "运行于当前工作区"}
          </p>
        </div>
        <div className="panel-host-heading-actions">
          <button
            disabled={!!confirmation || confirming || !!audioRequest || !!videoRequest}
            onClick={() => {
              if (
                window.confirm(
                  panelLocale === "en-US"
                    ? "Reloading discards unsaved Panel changes and stops its AI tasks. Reload?"
                    : "重新加载会丢失未保存的面板内容，并中止与当前面板关联的 AI 任务。确定继续？",
                )
              )
                setReload((value) => value + 1);
            }}
          >
            {panelLocale === "en-US" ? "Reload" : "重新加载"}
          </button>
          <button onClick={onClose}>
            {panelLocale === "en-US" ? "Back to Panels" : "返回面板"}
          </button>
        </div>
      </header>
      <div className="panel-host-status">
        {(prepared?.limitations ?? panel.compatibility.reasons).length > 0 && (
          <details className="panel-host-limitations">
            <summary>部分功能可用</summary>
            <p>面板界面可以使用；以下功能尚未接入网页，使用时会显示具体限制。</p>
            <ul>
              {(prepared?.limitations ?? panel.compatibility.reasons).map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </details>
        )}
        {notice && (
          <p className="panel-host-notice" role="status">
            {notice}
          </p>
        )}
        {confirmationNotice && (
          <p className="panel-host-notice" role="status">
            {confirmationNotice}
          </p>
        )}
        {directory && (
          <div className="panel-host-notice panel-host-directory" role="status">
            <p>
              文件保存在{prepared?.context.host === "desktop" ? "电脑" : "服务器"}目录：
              {directory.path}
            </p>
            {directory.url && (
              <>
                <div className="panel-host-actions panel-host-download-actions">
                  <a href={directory.url} target="_blank" rel="noopener noreferrer">
                    查看并下载文件
                  </a>
                  <CopyDownloadLink key={directory.url} url={directory.url} />
                </div>
                <p className="panel-host-download-help">
                  下载链接仅供当前已登录的浏览器使用，关闭面板后失效。
                </p>
              </>
            )}
          </div>
        )}
        {connectionStatus && (
          <p className="panel-host-notice" role="status">
            {connectionStatus}
          </p>
        )}
        {error && (
          <div className="panel-host-error" role="alert">
            <p>{error}</p>
            <button disabled={loading} onClick={() => setReload((value) => value + 1)}>
              重新打开面板
            </button>
          </div>
        )}
        {loading && (
          <p className="panel-host-loading" role="status">
            正在打开面板…
          </p>
        )}
      </div>
      {preview && (
        <section
          className="panel-host-preview"
          aria-label="文件预览"
          inert={!!confirmation || confirming || !!audioRequest || !!videoRequest}
          tabIndex={-1}
          ref={previewElement}
        >
          <header>
            <h2>{preview.name}</h2>
            <button onClick={() => (onPreviewClose ? onPreviewClose() : setPreview(undefined))}>
              关闭预览
            </button>
          </header>
          {!previewError && preview.kind === "video" && (
            <video
              key={preview.url}
              src={preview.url}
              controls
              playsInline
              preload="metadata"
              onError={() => setPreviewError(true)}
            />
          )}
          {!previewError && preview.kind === "audio" && (
            <audio
              key={preview.url}
              src={preview.url}
              controls
              preload="metadata"
              onError={() => setPreviewError(true)}
            />
          )}
          {!previewError && preview.kind === "image" && (
            <img
              key={preview.url}
              src={preview.url}
              alt={preview.name}
              onError={() => setPreviewError(true)}
            />
          )}
          {(previewError || preview.kind === "file") && (
            <p role="status">
              当前浏览器无法预览此文件。可以保存后打开；若保存失败，请重新打开面板检查访问权限。
            </p>
          )}
          <div className="panel-host-actions panel-host-download-actions">
            <a href={preview.downloadUrl} download={preview.name}>
              保存到此设备
            </a>
            <CopyDownloadLink key={preview.downloadUrl} url={preview.downloadUrl} />
          </div>
          <p className="panel-host-download-help">
            下载链接仅供当前已登录的浏览器使用，关闭面板后失效。
          </p>
        </section>
      )}
      {audioRequest && <PanelAudioDialog request={audioRequest} />}
      {videoRequest && <PanelVideoDialog request={videoRequest} />}
      {confirmation?.directory && (
        <PanelDirectoryPicker
          key={confirmation.directory.requestId}
          request={confirmation.directory}
          confirming={confirming}
          confirmationError={confirmationError}
        />
      )}
      {confirmation && !confirmation.directory && (
        <section
          className="panel-host-confirm"
          ref={confirmationElement}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !confirming) {
              event.preventDefault();
              confirmation.finish(false);
            }
          }}
          aria-label={
            confirmation.effect.effect === "external.open"
              ? translate("panelConfirmLink")
              : confirmation.effect.effect === "host.confirm"
                ? translate("panelConfirmOperation")
                : translate("panelConfirmTask")
          }
        >
          <h2>
            {confirmation.effect.effect === "external.open"
              ? translate("panelWantsLink")
              : confirmation.effect.effect === "host.confirm"
                ? confirmation.effect.title
                : translate("panelWantsTask")}
          </h2>
          {confirmation.effect.effect === "external.open" ? (
            <p className="panel-host-url">{confirmation.effect.url}</p>
          ) : confirmation.effect.effect === "host.confirm" ? (
            confirmation.effect.sections ? (
              <PanelConfirmationSections
                key={confirmation.effect.requestId}
                sections={confirmation.effect.sections}
                language={panelLanguage}
              />
            ) : (
              <pre>{confirmation.effect.body}</pre>
            )
          ) : (
            <pre>{confirmation.effect.prompt}</pre>
          )}
          {confirmationError && <p role="alert">{confirmationError}</p>}
          <div className="panel-host-actions">
            <button disabled={confirming} onClick={() => confirmation.finish(false)}>
              {translate("cancel")}
            </button>
            {confirmation.effect.effect === "external.open" ? (
              <a
                href={confirmation.effect.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => confirmation.finish(true)}
              >
                {translate("panelOpenLink")}
              </a>
            ) : (
              <button
                className="panel-host-primary"
                disabled={confirming}
                onClick={() => confirmation.finish(true)}
              >
                {confirming
                  ? translate("panelConfirming")
                  : confirmation.effect.effect === "host.confirm"
                    ? translate("panelConfirmRun")
                    : translate("panelSendTask")}
              </button>
            )}
          </div>
        </section>
      )}
      {prepared && (
        <iframe
          ref={frame}
          src={prepared.src}
          title={workbenchText(language, "panelFrameTitle", {
            title: localizedPanelTitle(panel.title, language),
          })}
          sandbox="allow-scripts allow-downloads allow-forms"
          referrerPolicy="no-referrer"
          inert={!!confirmation || confirming || !!audioRequest || !!videoRequest}
          onLoad={() => frameLifecycle.current?.loaded()}
          allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'"
          className="panel-host-frame"
        />
      )}
    </section>
  );
}
