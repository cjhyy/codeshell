import { parseExternalSessionPage } from "../../shared/mimi-recent-sessions.js";
import { MessageChannelMain, type BrowserWindow } from "electron";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DesktopWebRequestContext } from "@cjhyy/code-shell-server/desktop-web";
import { listPlugins } from "../plugins-service.js";
import type { ListSessions } from "../../shared/disk-session-query.js";
import { readMobileRecentActivity } from "./recent-activity.js";
import type {
  ExternalSessionPageRequest,
  ExternalSessionPage,
  MimiRecentSessionsSnapshot,
} from "../../shared/mimi-recent-sessions.js";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { readMimiChatNotes } from "./mimi-notes.js";
import { MobileMimiReplies, sendMobileMimiMessage, type MobileMimiChat } from "./mimi-entrance.js";

export function mobileWorkbench(options: {
  windows: Set<BrowserWindow>;
  list: ListSessions;
  externalSessions: (input: ExternalSessionPageRequest) => Promise<ExternalSessionPage>;
  recentSessions: () => Promise<MimiRecentSessionsSnapshot>;
  /**
   * The phone app's Mimi entrance. `accepted` fires once the message has
   * reached Mimi's queue; the reply itself is written to Mimi's Session.
   */
  chat: MobileMimiChat;
  /** Mimi's own Session id; the phone views it read-only. */
  mimiSessionId?: () => Promise<string | undefined>;
  /** The desktop character (MimiAppearance id); the phone shows its avatar. */
  mimiAppearance?: () => string | undefined;
  /**
   * Mimi finished a message this phone sent. The phone shows the notification
   * only while it is not open, so this fires for every finished turn.
   */
  notifyPhone?: (
    deviceId: string,
    outcome: "mimiReply" | "mimiFailed",
    clientMessageId: string,
  ) => void;
}) {
  const mimiReplies = new MobileMimiReplies();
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
    } else if (req.method === "GET" && url.pathname === "/api/v1/mobile-workbench/mimi") {
      const sessionId = await mimiSessionId();
      if (!sessionId) return json(503, { error: "Mimi 尚未就绪，请稍后重试" });
      let appearance: string | undefined;
      try {
        appearance = options.mimiAppearance?.();
      } catch {}
      // Older phones ignore the extra field; older desktops omit it.
      result = { sessionId, ...(typeof appearance === "string" && appearance && { appearance }) };
    } else if (req.method === "GET" && url.pathname === "/api/v1/mobile-workbench/mimi/notes") {
      // Briefs, notices and delivery receipts live only in Mimi's transcript;
      // the phone places them into her conversation as the Desktop chat does.
      const sessionId = await mimiSessionId();
      if (!sessionId) return json(503, { error: "Mimi 尚未就绪，请稍后重试" });
      const notes = await readMimiChatNotes(join(sessionsRoot(), sessionId, "transcript.jsonl"));
      result = { sessionId, notes };
    } else if (req.method === "GET" && url.pathname === "/api/v1/mobile-workbench/mimi/reply") {
      // Fallback for a phone whose view of Mimi's Session failed: the final
      // text of its own accepted message, once that turn has completed.
      result = mimiReplies.lookup(url.searchParams.get("clientMessageId"));
    } else if (req.method === "POST" && url.pathname.endsWith("/mimi")) {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) return json(413, { error: "消息太长" });
        chunks.push(Buffer.from(chunk));
      }
      let body: { message?: unknown; ack?: unknown; clientMessageId?: unknown } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString()) ?? {};
      } catch {}
      const message = body.message;
      if (typeof message !== "string" || !message.trim() || message.length > 8000)
        return json(400, { error: "请输入有效消息" });
      if (!(await ctx.isAuthorized())) return json(401, { error: "连接已失效" });
      try {
        result = await sendMobileMimiMessage(
          { message, ack: body.ack, clientMessageId: body.clientMessageId },
          {
            chat: options.chat,
            mimiSessionId,
            onLateFailure: (error) => console.warn("[mobile-workbench] Mimi turn failed", error),
            replies: mimiReplies,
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
