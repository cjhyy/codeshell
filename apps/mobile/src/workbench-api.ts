import { imageDataUri } from "./chat-image-source";
import type { SessionAttachmentParams } from "@cjhyy/code-shell-core/session-v2";
import {
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  MOBILE_MAX_IMAGE_BYTES,
} from "@codeshell/web/lib/mobileAttachments";
import { fetch as nativeFetch } from "expo/fetch";
import { remotePlatform } from "@codeshell/web/lib/platform";
import { remoteDeviceCredential } from "@codeshell/web/lib/accountRelaySession";

class SessionExpired extends Error {}
/** The connected desktop predates this request (it answered 404). */
export class WorkbenchCapabilityMissing extends Error {}

export function workbenchApi(origin: string) {
  let auth: Promise<void> | undefined;
  const platform = remotePlatform();
  let transport = platform.nativeAccountRelay;
  let desktopSession: string | undefined;
  async function withDeadline<T>(
    ms: number,
    timeoutMessage: string,
    run: (signal: AbortSignal) => Promise<T>,
    parent?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (parent?.aborted) cancel();
    else parent?.addEventListener("abort", cancel, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(timeoutMessage));
        controller.abort();
      }, ms);
    });
    try {
      return await Promise.race([run(controller.signal), timeout]);
    } finally {
      clearTimeout(timer!);
      parent?.removeEventListener("abort", cancel);
    }
  }
  const request = async (
    path: string,
    body?: object,
    cwd?: string,
    signal?: AbortSignal,
    method?: "PUT" | "POST",
    responseType: "json" | "image" | "attachment" = "json",
  ) => {
    const nativeRelay = !!platform.nativeAccountRelay;
    const relay = nativeRelay || platform.requireAccountRelay;
    const fetchHost = relay ? platform.fetch : nativeFetch;
    const response = await fetchHost(relay ? path : origin + path, {
      method: method ?? (body ? "POST" : "GET"),
      redirect: "error",
      credentials: "include",
      signal,
      headers: {
        Origin: origin,
        ...(responseType === "image" ? { Range: "bytes=0-" + (MOBILE_MAX_IMAGE_BYTES - 1) } : {}),
        ...(nativeRelay && desktopSession ? { "x-codeshell-desktop-session": desktopSession } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(cwd ? { "X-CodeShell-Workspace": encodeURIComponent(cwd) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      if (response.status === 401) {
        auth = undefined;
        throw new SessionExpired("电脑连接已失效，请重新验证。");
      }
      const detail = await response
        .json()
        .then((value: { error?: unknown; message?: unknown }) =>
          typeof value?.error === "string"
            ? value.error
            : typeof value?.message === "string"
              ? value.message
              : "",
        )
        .catch(() => "");
      if (detail && response.status !== 404) throw new Error(detail);
      if (response.status === 404)
        throw new WorkbenchCapabilityMissing("这台电脑尚未提供此能力，请更新桌面端。");
      throw new Error(`电脑请求失败（${response.status}）`);
    }
    if (responseType === "attachment") {
      const declared = response.headers.get("content-length");
      const length = Number(declared);
      const mime = response.headers.get("content-type") ?? "application/octet-stream";
      if (
        declared === null ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MOBILE_MAX_ATTACHMENT_TOTAL_BYTES
      )
        throw new Error("附件超过读取上限。");
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== length) throw new Error("附件读取未完成，请重试。");
      return { bytes, mime };
    }
    if (responseType === "image") {
      const length = Number(response.headers.get("content-length"));
      const range = response.headers.get("content-range");
      const total = range ? Number(range.split("/")[1]) : length;
      const mime = response.headers.get("content-type")?.split(";")[0]?.toLowerCase() ?? "";
      if (
        !/^image\/(png|jpeg|gif|webp)$/.test(mime) ||
        length > MOBILE_MAX_IMAGE_BYTES ||
        total > MOBILE_MAX_IMAGE_BYTES
      )
        throw new Error("图片无法预览");
      return imageDataUri(await response.arrayBuffer(), mime);
    }
    return response.json();
  };
  async function ready() {
    // A native link can reconnect through the remembered computer's cookie relay.
    const current = platform.nativeAccountRelay;
    if (transport !== current) {
      transport = current;
      auth = undefined;
      desktopSession = undefined;
    }
    auth ??= withDeadline(10000, "连接电脑超时，请重试。", (signal) =>
      request("/api/v1/desktop/session", remoteDeviceCredential(), undefined, signal),
    ).then(
      (session) => {
        if (current && transport === current) {
          if (typeof session?.desktopSession !== "string")
            throw new Error("请更新电脑端以使用中继工作台。");
          desktopSession = session.desktopSession;
        }
      },
      (e) => {
        auth = undefined;
        throw e;
      },
    );
    await auth;
  }
  async function read(
    path: string,
    cwd?: string,
    signal?: AbortSignal,
    responseType: "json" | "image" | "attachment" = "json",
  ) {
    await ready();
    const retrieve = () =>
      withDeadline(
        20000,
        "读取电脑数据超时，请刷新重试。",
        (s) => request(path, undefined, cwd, s, undefined, responseType),
        signal,
      );
    try {
      return await retrieve();
    } catch (error) {
      if (!(error instanceof SessionExpired) || signal?.aborted) throw error;
      await ready();
      return retrieve();
    }
  }
  return {
    ready,
    read<T>(path: string, cwd?: string, signal?: AbortSignal): Promise<T> {
      return read(path, cwd, signal);
    },
    readChatImage(path: string, cwd: string, signal: AbortSignal): Promise<string> {
      const query = new URLSearchParams({ path, workspace: cwd, inline: "true" });
      return read("/api/v1/files/content?" + query, cwd, signal, "image");
    },
    readSessionAttachment(
      input: SessionAttachmentParams,
      signal: AbortSignal,
      variant?: "thumbnail",
    ): Promise<{ bytes: ArrayBuffer; mime: string }> {
      const query = new URLSearchParams(input);
      if (variant) query.set("variant", variant);
      return read("/api/v1/session-attachments/content?" + query, undefined, signal, "attachment");
    },
    /** Writes a configuration resource; the Host answers with the new snapshot. */
    async put<T>(path: string, body: object, cwd?: string): Promise<T> {
      await ready();
      return withDeadline(45000, "等待电脑保存超时，请刷新确认结果。", (signal) =>
        request(path, body, cwd, signal, "PUT"),
      );
    },
    async queryQuota<T>(id: string): Promise<T> {
      if (!/^cli:[a-z0-9-]+$/.test(id)) throw new Error("服务商不支持额度查询。");
      await ready();
      return withDeadline(45000, "等待额度查询超时。", (signal) =>
        request("/api/v1/usage/providers/" + id, undefined, undefined, signal, "POST"),
      );
    },
    /**
     * Sends to Mimi; resolves once the message reached her. Her chat log gets
     * the message as a row with this id, and her reply after it.
     */
    async chat(message: string, clientMessageId: string): Promise<{ accepted: true }> {
      await ready();
      return withDeadline(120000, "等待电脑确认超时，消息可能已送达。", (signal) =>
        request("/api/v1/mobile-workbench/mimi", { message, clientMessageId }, undefined, signal),
      );
    },
  };
}
export type WorkbenchApi = ReturnType<typeof workbenchApi>;
