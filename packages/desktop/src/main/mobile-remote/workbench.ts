import {
  parseExternalSessionPage,
  type ExternalSessionPageRequest,
  type ExternalSessionPage,
  type MimiRecentSessionsSnapshot,
  type MimiChatPage,
  type MimiChatReadInput,
} from "@cjhyy/code-shell-pet/browser";
import type { BrowserWindow } from "electron";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DesktopWebRequestContext } from "@cjhyy/code-shell-server/desktop-web";
import { listPlugins } from "../plugins-service.js";
import type { ListSessions } from "../../shared/disk-session-query.js";
import { mimiImageRequest, readMimiImage, type MimiImages } from "./mimi-image.js";
import { readMobileRecentActivity } from "./recent-activity.js";
import {
  MOBILE_BACKGROUND_TASKS_PATH,
  respondMobileBackgroundTasks,
  type ReadMobileBackgroundTasks,
} from "./background-tasks.js";
import {
  MIMI_UPLOAD_PATH,
  readMobileMimiAttachments,
  mimiChatPageRequest,
  sendMobileMimiMessage,
  type MobileMimiChat,
  type MobileMimiUpload,
} from "./mimi-entrance.js";

export function mobileWorkbench(options: {
  windows: Set<BrowserWindow>;
  list: ListSessions;
  externalSessions: (input: ExternalSessionPageRequest) => Promise<ExternalSessionPage>;
  recentSessions: () => Promise<MimiRecentSessionsSnapshot>;
  /**
   * The phone app's Mimi entrance. `accepted` fires once the message has
   * reached Mimi's queue; her reply is a row of her chat log.
   */
  chat: MobileMimiChat;
  /** A page of Mimi's chat log: the rows every Mimi window shows. */
  chatLog: (input: MimiChatReadInput) => Promise<MimiChatPage>;
  /** Mimi's own Session id; the phone views it read-only. */
  mimiSessionId?: () => Promise<string | undefined>;
  /** The desktop character (MimiAppearance id); the phone shows its avatar. */
  mimiAppearance?: () => string | undefined;
  mimiImages?: MimiImages;
  /**
   * Mimi finished a message this phone sent. The phone shows the notification
   * only while it is not open, so this fires for every finished turn.
   */
  notifyPhone?: (
    deviceId: string,
    outcome: "mimiReply" | "mimiFailed",
    clientMessageId: string,
  ) => void;
  /** Read-only background work this device may see; "unavailable" until the Task inbox is ready. */
  backgroundTasks?: ReadMobileBackgroundTasks;
}) {
  let activeImages = 0;
  const mimiSessionId = async () => {
    try {
      const id = await options.mimiSessionId?.();
      return typeof id === "string" && id ? id : undefined;
    } catch {
      return undefined;
    }
  };
  return async (req: IncomingMessage, res: ServerResponse, ctx: DesktopWebRequestContext) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/api/v1/mobile-workbench/")) return false;
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
      return true;
    };
    let result: unknown;
    if (req.method === "GET" && url.pathname.endsWith("/plugins")) {
      result = {
        plugins: listPlugins(ctx.cwd).map(
          ({ name, displayName, version, sourceLabel, skillCount }) => ({
            name,
            displayName,
            version,
            sourceLabel,
            skillCount,
          }),
        ),
      };
    } else if (
      req.method === "GET" &&
      url.pathname === "/api/v1/mobile-workbench/external-sessions"
    ) {
      const source = url.searchParams.get("source");
      const before = url.searchParams.has("before")
        ? Number(url.searchParams.get("before"))
        : undefined;
      const skipped = url.searchParams.has("skipped")
        ? Number(url.searchParams.get("skipped"))
        : undefined;
      let request: ExternalSessionPageRequest;
      try {
        request = parseExternalSessionPage({ source, before, skipped });
      } catch {
        return json(400, { error: "无效的会话分页参数" });
      }
      result = await options.externalSessions(request);
    } else if (
      req.method === "GET" &&
      url.pathname === "/api/v1/mobile-workbench/recent-sessions"
    ) {
      result = await readMobileRecentActivity(options.list, options.recentSessions);
    } else if (req.method === "GET" && url.pathname.endsWith("/activity")) {
      const { MessageChannelMain } = await import("electron");
      const live = new Map<string, string[]>();
      const snapshots = await Promise.all(
        [...options.windows]
          .filter((w) => !w.isDestroyed())
          .map(
            (w) =>
              new Promise<Array<[string, string[]]>>((resolve) => {
                const { port1, port2 } = new MessageChannelMain();
                const finish = (pairs: Array<[string, string[]]>) => {
                  clearTimeout(timer);
                  port1.close();
                  resolve(pairs);
                };
                const timer = setTimeout(() => finish([]), 1500);
                port1.once("message", (e) => finish(Array.isArray(e.data) ? e.data : []));
                port1.start();
                try {
                  w.webContents.postMessage("mobile:open-panel-summary", null, [port2]);
                } catch {
                  finish([]);
                }
              }),
          ),
      );
      for (const rows of snapshots)
        for (const [id, tabs] of rows)
          if (typeof id === "string" && Array.isArray(tabs))
            live.set(id, [
              ...new Set([...(live.get(id) ?? []), ...tabs.filter((t) => typeof t === "string")]),
            ]);
      const sessions = await Promise.all(
        [...live.keys()]
          .slice(0, 256)
          .map(async (id) =>
            (await options.list({ sessionId: id, limit: 1 })).sessions.find(
              (s) => s.id === id && !s.parentSessionId && s.origin !== "subagent",
            ),
          ),
      );
      result = {
        sessions: sessions.flatMap((s) =>
          s ? [{ id: s.id, title: s.title, panels: live.get(s.id) }] : [],
        ),
      };
    } else if (req.method === "GET" && url.pathname === MOBILE_BACKGROUND_TASKS_PATH) {
      const reply = await respondMobileBackgroundTasks(
        url.searchParams,
        ctx,
        options.backgroundTasks,
      );
      if (reply.status !== 200) return json(reply.status, reply.body);
      result = reply.body;
    } else if (url.pathname === "/api/v1/mobile-workbench/quick-chat") {
      // Legacy phones interpret 404 as an unavailable capability. Never
      // forward an old local transcript to a Session or to a model.
      return json(404, { error: "请更新手机端并从已保存的主会话打开快聊。" });
    } else if (req.method === "GET" && url.pathname === "/api/v1/mobile-workbench/mimi") {
      const sessionId = await mimiSessionId();
      if (!sessionId) return json(503, { error: "Mimi 尚未就绪，请稍后重试" });
      let appearance: string | undefined;
      try {
        appearance = options.mimiAppearance?.();
      } catch {}
      // Older phones ignore the extra field; older desktops omit it.
      result = {
        sessionId,
        attachments: true,
        ...(options.mimiImages && { historyImages: true }),
        ...(typeof appearance === "string" && appearance && { appearance }),
      };
    } else if (req.method === "GET" && url.pathname === "/api/v1/mobile-workbench/mimi/chat") {
      // Rows written after this read reach the phone as `mimi/chat.changed` lines.
      const input = mimiChatPageRequest(url.searchParams);
      if (!input) return json(400, { error: "无效的分页参数" });
      try {
        result = await options.chatLog(input);
      } catch {
        return json(503, { error: "Mimi 尚未就绪，请稍后重试" });
      }
    } else if (req.method === "GET" && url.pathname === MIMI_UPLOAD_PATH && options.mimiImages) {
      const ref = mimiImageRequest(url.searchParams);
      if (!ref) return json(400, { error: "图片引用无效" });
      if (activeImages >= 4) return json(429, { error: "图片读取繁忙，请稍后重试" });
      activeImages++;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timer = setTimeout(cancel, 20000);
      res.once("close", cancel);
      try {
        if (!(await ctx.isAuthorized())) return json(401, { error: "连接已失效" });
        const image = await readMimiImage(
          ref,
          options.mimiImages,
          options.chatLog,
          controller.signal,
        );
        if (res.destroyed) return true;
        if (!image || ref.sessionId !== (await mimiSessionId()))
          return json(410, { error: "图片已不可用" });
        if (!(await ctx.isAuthorized())) return json(401, { error: "连接已失效" });
        controller.signal.throwIfAborted();
        res.writeHead(200, {
          "Content-Type": image.mime,
          "Content-Length": image.bytes.byteLength,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        res.end(image.bytes);
        return true;
      } catch {
        if (res.destroyed || res.headersSent) return true;
        return json(503, { error: "暂时无法读取图片" });
      } finally {
        activeImages--;
        clearTimeout(timer);
        res.off("close", cancel);
      }
    } else if (
      req.method === "POST" &&
      (url.pathname === "/api/v1/mobile-workbench/mimi" || url.pathname === MIMI_UPLOAD_PATH)
    ) {
      const uploading = url.pathname === MIMI_UPLOAD_PATH;
      // Leave the text endpoint small. 20 MiB of bytes plus base64 padding and JSON.
      const maxBytes = uploading ? 28 * 1024 * 1024 : 32768;
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) return json(413, { error: "消息太长" });
        chunks.push(Buffer.from(chunk));
      }
      let body: {
        message?: unknown;
        clientMessageId?: unknown;
        attachments?: unknown;
        sessionId?: unknown;
      } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString()) ?? {};
      } catch {}
      const message = body.message;
      if (
        typeof message !== "string" ||
        (!uploading && (!message.trim() || body.attachments !== undefined)) ||
        message.length > 8000
      )
        return json(400, { error: "请输入有效消息" });
      if (!(await ctx.isAuthorized())) return json(401, { error: "连接已失效" });
      let upload: MobileMimiUpload | undefined;
      if (uploading) {
        const attachments = readMobileMimiAttachments(body.attachments);
        if (!attachments || typeof body.sessionId !== "string" || !body.sessionId)
          return json(400, { error: "附件无效，最多 4 个，单个不超过 10 MB，合计不超过 20 MB" });
        upload = { attachments, sessionId: body.sessionId };
      }
      try {
        result = await sendMobileMimiMessage(
          { message, clientMessageId: body.clientMessageId, upload },
          {
            chat: options.chat,
            onLateFailure: (error) => console.warn("[mobile-workbench] Mimi turn failed", error),
            ...(options.notifyPhone &&
              typeof body.clientMessageId === "string" && {
                settled: (outcome: "mimiReply" | "mimiFailed") =>
                  options.notifyPhone!(ctx.deviceId, outcome, body.clientMessageId as string),
              }),
          },
        );
      } catch (error) {
        // Report why Mimi could not answer instead of an opaque 500.
        return json(503, {
          error: error instanceof Error && error.message ? error.message : "Mimi 暂时无法回复",
        });
      }
    } else return json(404, { error: "未找到此能力" });
    return (await ctx.isAuthorized()) ? json(200, result) : json(401, { error: "连接已失效" });
  };
}
