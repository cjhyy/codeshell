import { checkDirectory, checkPreview, type ProjectEntry } from "./project-files";
import { phoneText } from "./phone-messages";
import { TASKS_PATH, TasksUnavailable } from "./activity-feed";
import type { PhoneAttachment } from "./message-draft";
import { readImageBody, type ImageProgress } from "./image-transfer";
import { attachmentBase64, imageDataUri } from "./chat-image-source";
import type { SessionAttachmentParamsV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  MOBILE_MAX_IMAGE_BYTES,
} from "@codeshell/web/lib/mobileAttachments";
import { fetch as nativeFetch } from "expo/fetch";
import { remotePlatform } from "@codeshell/web/lib/platform";
import { remoteDeviceCredential } from "@codeshell/web/lib/accountRelaySession";

import { DisplayStore, HostAccessLost, WorkbenchCapabilityMissing } from "./display-state";
export { WorkbenchCapabilityMissing };
export type MimiImageRef = { sessionId: string; seq: number; index: number };
class SessionExpired extends HostAccessLost {}
type ResponseType = "json" | "image" | "attachment" | "thumbnail";

export function workbenchApi(origin: string, display: DisplayStore) {
  // Leave one of the four Host slots for opening an original.
  const thumbnails = new Set<Promise<unknown>>();
  let accessRevision = 0;
  const invalidations = new Set<(status: number) => void>();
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
    responseType: ResponseType = "json",
    progress?: ImageProgress,
  ) => {
    const attachment = responseType === "attachment" || responseType === "thumbnail";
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
      // A missing original or unsupported thumbnail does not revoke the paired computer.
      if (attachment && response.status === 410)
        throw new Error(
          phoneText(responseType === "thumbnail" ? "tapForOriginal" : "originalChanged"),
        );
      if ([401, 403, 410].includes(response.status)) {
        accessRevision++;
        display.clear();
        invalidations.forEach((invalidate) => invalidate(response.status));
      }
      if (response.status === 503 && path === TASKS_PATH) throw new TasksUnavailable();
      if (response.status === 401) {
        auth = undefined;
        throw new SessionExpired(phoneText("connectionExpired"));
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
      if (response.status === 403 || response.status === 410)
        throw new HostAccessLost(detail || phoneText("readAccessDenied"));
      if (detail && response.status !== 404) throw new Error(detail);
      if (response.status === 404)
        throw new WorkbenchCapabilityMissing(phoneText("featureUpdateRequired"));
      throw new Error(phoneText("httpFailure", { status: response.status }));
    }
    const readBytes = async (length: number) => {
      try {
        const bytes = await readImageBody(response, length, signal, progress);
        if ((attachment || length) && bytes.byteLength !== length)
          throw new Error(phoneText("attachmentIncomplete"));
        return bytes;
      } catch (error) {
        if (error instanceof RangeError)
          throw new Error(phoneText("attachmentIncomplete"), { cause: error });
        throw error;
      }
    };
    if (attachment) {
      const declared = response.headers.get("content-length");
      const length = Number(declared);
      const mime = response.headers.get("content-type") ?? "application/octet-stream";
      if (
        declared === null ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MOBILE_MAX_ATTACHMENT_TOTAL_BYTES
      )
        throw new Error(phoneText("attachmentTooLarge"));
      return { bytes: await readBytes(length), mime };
    }
    if (responseType === "image") {
      const length = Number(response.headers.get("content-length"));
      const range = response.headers.get("content-range");
      const total = range ? Number(range.split("/")[1]) : length;
      const mime = response.headers.get("content-type")?.split(";")[0]?.toLowerCase() ?? "";
      if (
        !/^image\/(png|jpeg|gif|webp)$/.test(mime) ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MOBILE_MAX_IMAGE_BYTES ||
        total > MOBILE_MAX_IMAGE_BYTES
      )
        throw new Error(phoneText("imagePreviewUnavailable"));
      return imageDataUri(await readBytes(length), mime);
    }
    return response.json();
  };
  async function ready() {
    if (platform.gateway) return;
    // A native link can reconnect through the remembered computer's cookie relay.
    const current = platform.nativeAccountRelay;
    if (transport !== current) {
      transport = current;
      auth = undefined;
      desktopSession = undefined;
    }
    auth ??= withDeadline(10000, phoneText("connectionTimedOutTryAgain"), (signal) =>
      request("/api/v1/desktop/session", remoteDeviceCredential(), undefined, signal),
    ).then(
      (session) => {
        if (current && transport === current) {
          if (typeof session?.desktopSession !== "string")
            throw new Error(phoneText("relayUpdateRequired"));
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
    responseType: ResponseType = "json",
    progress?: ImageProgress,
  ) {
    await ready();
    const retrieve = () =>
      withDeadline(
        20000,
        phoneText("requestTimedOut"),
        (s) => request(path, undefined, cwd, s, undefined, responseType, progress),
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
    /** 401 is an expired session that may recover; 403 and 410 are refusals. */
    onAccessLost(invalidate: (status: number) => void) {
      invalidations.add(invalidate);
      return () => {
        invalidations.delete(invalidate);
      };
    },
    display,
    read<T>(path: string, cwd?: string, signal?: AbortSignal): Promise<T> {
      return read(path, cwd, signal);
    },
    readChatImage(
      path: string,
      cwd: string,
      signal: AbortSignal,
      progress?: ImageProgress,
    ): Promise<string> {
      const query = new URLSearchParams({ path, workspace: cwd, inline: "true" });
      return read("/api/v1/files/content?" + query, cwd, signal, "image", progress);
    },
    async listFolder(cwd: string, folder: string, signal: AbortSignal) {
      const query = new URLSearchParams({ workspace: cwd, path: folder });
      return checkDirectory(await read("/api/v1/files?" + query, cwd, signal), folder);
    },
    async previewFile(cwd: string, entry: ProjectEntry, signal: AbortSignal) {
      const revision = accessRevision;
      const link = platform.nativeAccountRelay;
      const checkAccess = () => {
        if (signal.aborted || link !== platform.nativeAccountRelay || revision !== accessRevision)
          throw new Error(phoneText("attachmentAccessChanged"));
      };
      const query = new URLSearchParams({ workspace: cwd, path: entry.path, preview: "true" });
      const result = checkPreview(await read("/api/v1/files/content?" + query, cwd, signal), entry);
      checkAccess();
      if (result.kind !== "image") return result;
      if (entry.size > MOBILE_MAX_IMAGE_BYTES) return { kind: "binary" } as const;
      const uri = await this.readChatImage(entry.path, cwd, signal);
      checkAccess();
      return { kind: "image", uri } as const;
    },
    async downloadFile(
      cwd: string,
      entry: ProjectEntry,
      signal: AbortSignal,
    ): Promise<ArrayBuffer> {
      const revision = accessRevision;
      const link = platform.nativeAccountRelay;
      const query = new URLSearchParams({ workspace: cwd, path: entry.path });
      const result = await read("/api/v1/files/content?" + query, cwd, signal, "attachment");
      if (signal.aborted || link !== platform.nativeAccountRelay || revision !== accessRevision)
        throw new Error(phoneText("attachmentAccessChanged"));
      if (result.bytes.byteLength !== entry.size) throw new Error(phoneText("originalChanged"));
      return result.bytes;
    },
    async readSessionAttachment(
      input: SessionAttachmentParamsV3 | MimiImageRef,
      signal: AbortSignal,
      variant?: "thumbnail",
      progress?: ImageProgress,
    ): Promise<{ bytes: ArrayBuffer; mime: string }> {
      const revision = accessRevision;
      const link = platform.nativeAccountRelay;
      const current = () => {
        if (signal.aborted || link !== platform.nativeAccountRelay || revision !== accessRevision)
          throw new Error(phoneText("attachmentAccessChanged"));
      };
      while (variant && thumbnails.size >= 3) {
        await Promise.race(thumbnails).catch(() => {});
        current();
      }
      current();
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input)) query.set(key, String(value));
      if (variant) query.set("variant", variant);
      const pending = read(
        ("seq" in input
          ? "/api/v1/mobile-workbench/mimi/attachments?"
          : "/api/v1/session-attachments/content?") + query,
        undefined,
        signal,
        variant ?? "attachment",
        progress,
      );
      if (variant) thumbnails.add(pending);
      try {
        const result = await pending;
        current();
        if (variant && result.bytes.byteLength > 256 * 1024)
          throw new Error(phoneText("thumbnailTooLarge"));
        return result;
      } finally {
        thumbnails.delete(pending);
      }
    },
    /** Writes a configuration resource; the Host answers with the new snapshot. */
    async put<T>(path: string, body: object, cwd?: string): Promise<T> {
      await ready();
      return withDeadline(45000, phoneText("saveTimedOut"), (signal) =>
        request(path, body, cwd, signal, "PUT"),
      );
    },
    async queryQuota<T>(id: string): Promise<T> {
      if (!/^cli:[a-z0-9-]+$/.test(id)) throw new Error(phoneText("noProviderQuota"));
      await ready();
      return withDeadline(45000, phoneText("quotaCheckTimedOut"), (signal) =>
        request("/api/v1/usage/providers/" + id, undefined, undefined, signal, "POST"),
      );
    },
    /**
     * Sends to Mimi; resolves once the message reached her. Her chat log gets
     * the message as a row with this id, and her reply after it.
     */
    async chat(
      message: string,
      clientMessageId: string,
      upload?: { sessionId: string; files: PhoneAttachment[] },
    ): Promise<{ accepted: true }> {
      await ready();
      const revision = accessRevision;
      const attachments: {
        kind: "file" | "image";
        name: string;
        size: number;
        mimeType: string;
        dataBase64: string;
      }[] = [];
      for (const { file, kind } of upload?.files ?? []) {
        if (file.size <= 0 || file.size > MOBILE_MAX_IMAGE_BYTES)
          throw new Error(phoneText("fileSize", { size: 10 }));
        const bytes = await file.arrayBuffer();
        if (bytes.byteLength !== file.size) throw new Error(phoneText("attachmentIncomplete"));
        attachments.push({
          kind: kind ?? "image",
          name: file.name,
          size: file.size,
          mimeType: file.type || "application/octet-stream",
          dataBase64: attachmentBase64(bytes),
        });
      }
      if (revision !== accessRevision) throw new HostAccessLost(phoneText("readAccessDenied"));
      const reply = await withDeadline(120000, phoneText("confirmationTimedOut"), (signal) =>
        request(
          upload ? "/api/v1/mobile-workbench/mimi/attachments" : "/api/v1/mobile-workbench/mimi",
          { message, clientMessageId, ...(upload && { sessionId: upload.sessionId, attachments }) },
          undefined,
          signal,
        ),
      );
      if (reply?.accepted !== true) throw new Error(phoneText("checkConversationDelivery"));
      return { accepted: true };
    },
  };
}
export type WorkbenchApi = ReturnType<typeof workbenchApi>;
