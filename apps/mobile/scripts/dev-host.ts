/**
 * Development Host for the mobile app.
 *
 * Runs the real RemoteHostManager (pairing, device auth, WebSocket transport)
 * from packages/server, with an in-memory stand-in for the agent: sessions,
 * streamed replies, a tool call and an approval prompt. It lets the app be
 * exercised end to end without starting Desktop or spending model calls.
 *
 *   bun apps/mobile/scripts/dev-host.ts            # LAN address, port 7788
 *   PORT=7790 HOST=127.0.0.1 bun apps/mobile/scripts/dev-host.ts
 *
 * Messages containing "审批" or "approve" trigger a Bash tool call that waits
 * for an approval decision from the phone.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteHostManager } from "../../../packages/server/src/mobile-remote/remote-host-manager.ts";
import { TrustedDeviceStore } from "../../../packages/server/src/mobile-remote/trusted-device-store.ts";
import { MobileUploadService } from "../../../packages/server/src/mobile-remote/mobile-upload-service.ts";

type Ws = { send(data: string): void; readyState: number; OPEN: number };
type Event = Record<string, unknown> & { type: string; deviceId?: string; viewerId?: string };

interface Session {
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  history: unknown[];
  running?: { stop(): void };
  /** Set for a session run by an external CLI (Codex / Claude Code). */
  provider?: "codex" | "claude-code";
  model?: string;
}

const port = Number(process.env.PORT ?? 7788);
const host = process.env.HOST ?? "lan";
const stateDir = process.env.DEV_HOST_STATE ?? mkdtempSync(join(tmpdir(), "codeshell-dev-host-"));

const sessions = new Map<string, Session>();
function addSession(
  title: string,
  cwd: string,
  ageMinutes: number,
  turns: Array<[string, string]>,
  runtime?: Pick<Session, "provider" | "model">,
) {
  const id = `dev-${sessions.size + 1}`;
  const history: unknown[] = [];
  for (const [user, assistant] of turns) {
    history.push(line(id, { type: "user_message", text: user }));
    history.push(line(id, { type: "stream_request_start" }));
    history.push(line(id, { type: "text_delta", text: assistant }));
    history.push(line(id, { type: "turn_complete", reason: "completed" }));
  }
  sessions.set(id, {
    id,
    title,
    cwd,
    updatedAt: Date.now() - ageMinutes * 60_000,
    history,
    ...runtime,
  });
}

function line(sessionId: string, event: Record<string, unknown>) {
  return { jsonrpc: "2.0", method: "agent/streamEvent", params: { sessionId, event } };
}

addSession("修复登录页样式", "/Users/dev/projects/web-app", 3, [
  [
    "登录按钮在手机上被键盘挡住了",
    "我看了一下 `LoginForm.tsx`，键盘弹出时没有调整布局。已经改成随键盘上移。",
  ],
]);
addSession("整理发布清单", "/Users/dev/projects/codeshell", 95, [
  ["列一下这次发版要做的事", "1. 更新版本号\n2. 重新生成锁文件\n3. 跑完整测试\n4. 打 tag"],
]);

// An external CLI session, for checking that picking a native model from it
// opens a new native session and carries the draft over.
addSession(
  "Codex 重构测试",
  "/Users/dev/projects/codeshell",
  30,
  [["把这个模块拆成两个文件", "已拆成 `parser.ts` 和 `runner.ts`。"]],
  { provider: "codex", model: "gpt-6.1-codex" },
);

// A completed text tool makes the collapsed transcript usable in the simulator.
const release = sessions.get("dev-2")!;
release.history.push(
  line(release.id, {
    type: "tool_use_start",
    toolCall: { id: "dev-read-checklist", toolName: "Read", args: { file_path: "CHANGELOG.md" } },
  }),
  line(release.id, {
    type: "tool_result",
    result: {
      id: "dev-read-checklist",
      result: "发布日期待确认。版本号、变更记录和测试报告已整理。",
    },
  }),
  line(release.id, { type: "turn_complete", reason: "completed" }),
);
const projects = [...new Set([...sessions.values()].map((session) => session.cwd))].map((path) => ({
  id: path.split("/").pop()!,
  name: path.split("/").pop()!,
  path,
}));

/**
 * A scripted stand-in for the Desktop web API: the configuration resource the
 * App's model picker and settings read and write. No credentials, no files.
 */
const defaultConfiguration = {
  workspace: { path: "/Users/dev/projects/web-app", settingsScope: "local", skillDirectories: [] },
  defaults: { text: "sol", auxText: "" } as { text?: string; auxText?: string },
  connections: [
    {
      id: "sol",
      catalogId: "openai",
      tag: "text",
      model: "gpt-6.1-sol",
      baseUrl: "",
      hasApiKey: true,
      needsKey: true,
    },
    {
      id: "opus",
      catalogId: "anthropic",
      tag: "text",
      model: "claude-opus-5-5",
      baseUrl: "",
      hasApiKey: true,
      needsKey: true,
    },
    {
      id: "local",
      catalogId: "openrouter",
      tag: "text",
      model: "qwen-4-coder",
      baseUrl: "",
      hasApiKey: false,
      needsKey: true,
    },
  ],
  catalog: [
    {
      id: "openai",
      displayName: "OpenAI",
      modelPresets: [
        {
          value: "gpt-6.1-sol",
          label: "GPT-6.1 Sol",
          maxContextTokens: 400000,
          supportsVision: true,
          parameters: [],
        },
      ],
    },
    {
      id: "anthropic",
      displayName: "Anthropic",
      modelPresets: [
        {
          value: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          maxContextTokens: 1000000,
          supportsVision: true,
          parameters: [],
        },
      ],
    },
    { id: "openrouter", displayName: "OpenRouter", modelPresets: [] },
  ],
  plugins: [{ name: "design-kit", enabled: true }],
  skills: [
    { name: "frontend-design", description: "界面设计与样式指导", source: "user", enabled: true },
    {
      name: "release-notes",
      description: "根据提交生成发布说明",
      source: "project",
      enabled: false,
    },
  ],
  mcpServers: [
    { name: "github", transport: "stdio", enabled: true },
    { name: "figma", transport: "http", enabled: false },
  ],
  restartRequired: false,
};
const globalConfiguration = structuredClone(defaultConfiguration);
globalConfiguration.workspace = { path: "", settingsScope: "user", skillDirectories: [] };
globalConfiguration.skills = globalConfiguration.skills.filter(
  (skill) => skill.source !== "project",
);
const projectConfigurations = new Map<string, typeof defaultConfiguration>();
for (const project of projects) {
  const value = structuredClone(defaultConfiguration);
  value.workspace.path = project.path;
  projectConfigurations.set(project.path, value);
}
const projectSkill = {
  content: "---\ndescription: 根据提交生成发布说明\n---\n整理本次发布的主要更改。",
  revision: "1",
};
async function readBody(request: import("node:http").IncomingMessage) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}
// Mimi's chat log: the rows her page reads (GET /mimi/chat). Each write is
// pushed as a `mimi/chat.changed` line, as the Desktop Host does.
const mimiChat = {
  petSessionId: "dev-mimi",
  seq: 0,
  entries: [] as Array<Record<string, unknown> & { seq: number }>,
};
function addMimiChatRows(entries: Array<Record<string, unknown>>) {
  const at = Date.now();
  const lines = entries.map((entry) => {
    const seq = ++mimiChat.seq;
    mimiChat.entries.push({ at, ...entry, seq, rev: seq });
    return { seq, op: "add", entry: { at, ...entry } };
  });
  manager.broadcastRaw(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "mimi/chat.changed",
      params: { petSessionId: mimiChat.petSessionId, lines },
    }),
  );
}
const sampleClaudeSession = {
  source: "claude",
  sessionId: "demo-claude-layout",
  title: "检查移动端布局",
  cwd: "/Users/dev/projects/web-app",
  lastActiveAt: Date.now() - 12 * 60_000,
  latest: { role: "assistant", text: "登录页在窄屏下的按钮间距已调整。" },
};
const webApi = {
  start() {},
  async close() {},
  revokeDevice() {},
  async handle(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ) {
    const url = new URL(request.url ?? "/", "http://localhost");
    const global =
      url.pathname === "/api/v1/configuration/global" ||
      url.pathname.startsWith("/api/v1/configuration/global/");
    const path = global
      ? url.pathname.replace("/configuration/global", "/configuration")
      : url.pathname;
    const header = request.headers["x-codeshell-workspace"];
    const cwd =
      typeof header === "string" ? decodeURIComponent(header) : defaultConfiguration.workspace.path;
    const configuration = global
      ? globalConfiguration
      : (projectConfigurations.get(cwd) ?? defaultConfiguration);
    const send = (value: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
      return true;
    };
    if (path === "/api/v1/desktop/session" && request.method === "POST") return send({ ok: true });
    if (path === "/api/v1/mobile-workbench/recent-sessions" && request.method === "GET") {
      const refreshedAt = Date.now();
      return send({
        nativeSessions: sessionList().slice(0, 30),
        external: {
          sinceDays: 1,
          refreshedAt,
          sources: { claude: { enabled: true }, codex: { enabled: true } },
          sessions: [sampleClaudeSession],
        },
        refreshedAt,
        errors: [],
      });
    }
    if (path === "/api/v1/mobile-workbench/mimi/chat" && request.method === "GET") {
      const before = Number(url.searchParams.get("beforeSeq")) || Infinity;
      const older = mimiChat.entries.filter((entry) => entry.seq < before);
      const entries = older.slice(-60);
      return send({
        petSessionId: mimiChat.petSessionId,
        entries,
        hasMore: older.length > entries.length,
      });
    }
    if (path === "/api/v1/mobile-workbench/mimi" && request.method === "POST") {
      const { message, clientMessageId } = await readBody(request);
      const id = typeof clientMessageId === "string" ? clientMessageId : `mobile-${Date.now()}`;
      addMimiChatRows([{ id, who: "you", kind: "text", text: String(message), from: "phone" }]);
      setTimeout(
        () =>
          addMimiChatRows([
            {
              id: `reply:${id}`,
              who: "mimi",
              kind: "text",
              text: "演示电脑收到了你的消息：" + String(message).slice(0, 200),
              answers: id,
            },
          ]),
        600,
      );
      return send({ accepted: true });
    }
    if (path === "/api/v1/configuration" && request.method === "GET") return send(configuration);
    if (path === "/api/v1/configuration/defaults" && request.method === "PUT") {
      const body = await readBody(request);
      if (typeof body.text === "string") configuration.defaults.text = body.text;
      if ("auxText" in body) configuration.defaults.auxText = body.auxText ?? "";
      return send(configuration);
    }
    if (path === "/api/v1/mobile-workbench/plugins")
      return send({ plugins: configuration.plugins });
    if (path === "/api/v1/skills") return send({ skills: configuration.skills, directories: [] });
    if (global && path === "/api/v1/configuration/skill") {
      const name = url.searchParams.get("name");
      return send({
        name,
        content: configuration.skills.find((item) => item.name === name)?.description ?? "",
      });
    }
    if (global && path === "/api/v1/configuration/mcp" && request.method === "PUT") {
      const body = await readBody(request);
      const entry = configuration.mcpServers.find((item) => item.name === body.name);
      if (entry) entry.enabled = body.enabled === true;
      return send(configuration);
    }
    if (path === "/api/v1/skills/detail") {
      const name = new URL(request.url!, "http://localhost").searchParams.get("name");
      return send(
        name === "release-notes"
          ? { name, ...projectSkill, editable: true }
          : {
              name,
              content: configuration.skills.find((item) => item.name === name)?.description,
              editable: false,
              revision: "1",
            },
      );
    }
    if (path === "/api/v1/skills/local" && request.method === "PUT") {
      const body = await readBody(request);
      if (body.name === "release-notes" && body.revision === projectSkill.revision) {
        projectSkill.content = body.content;
        projectSkill.revision = String(Number(projectSkill.revision) + 1);
        return send({ ok: true, name: body.name });
      }
      response.writeHead(409);
      response.end(JSON.stringify({ error: "Skill 已更改，请重新打开。" }));
      return true;
    }
    if (path === "/api/v1/configuration/plugins" && request.method === "PUT") {
      const body = await readBody(request);
      const plugin = configuration.plugins.find((item) => item.name === body.name);
      if (plugin) plugin.enabled = body.enabled === true;
      return send(configuration);
    }
    const mcp = /^\/api\/v1\/mcp\/servers\/([^/]+)\/enabled$/.exec(path);
    if (mcp && request.method === "PUT") {
      const body = await readBody(request);
      const server = configuration.mcpServers.find(
        (item) => item.name === decodeURIComponent(mcp[1]!),
      );
      if (server) server.enabled = body.enabled === true;
      return send({
        workspacePath: configuration.workspace.path,
        servers: configuration.mcpServers,
      });
    }
    if (path === "/api/v1/configuration/skills" && request.method === "PUT") {
      const body = await readBody(request);
      const skill = configuration.skills.find((item) => item.name === body.name);
      if (skill) skill.enabled = body.enabled === true;
      return send(configuration);
    }
    return false;
  },
};

// Real upload tickets, so images over the inline limit take the same path as on Desktop.
const uploads = new MobileUploadService({ rootDir: join(stateDir, "uploads") });

const manager = new RemoteHostManager({
  webApi,
  uploads,
  nativeModelSelection: true,
  describeHost: async () => ({
    name: "CodeShell 演示电脑",
    environmentId: "9ac69522-6502-450e-bd71-eac4fa803608",
  }),
  devices: new TrustedDeviceStore(join(stateDir, "devices.json")),
  onClientEvent: (raw, ws) => handle(raw as Event, ws as unknown as Ws),
});

function reply(ws: Ws, event: unknown) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
}
function emit(session: Session, event: Record<string, unknown>) {
  const payload = line(session.id, event);
  session.history.push(payload);
  session.updatedAt = Date.now();
  manager.broadcastRaw(JSON.stringify(payload));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pendingApprovals = new Map<
  string,
  {
    sessionId: string;
    message: string;
    resolve: (approved: boolean) => void;
  }
>();
const selectedByViewer = new Map<string, string>();

function sessionList() {
  return [...sessions.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ id, title, cwd, updatedAt, provider, model }) => ({
      id,
      title,
      cwd,
      updatedAt,
      lastActivityAt: updatedAt,
      awaitingApproval: [...pendingApprovals.values()].some((p) => p.sessionId === id),
      origin: "desktop" as const,
      ...(provider ? { provider } : {}),
      model: model ?? "dev-model",
    }));
}

async function streamText(session: Session, text: string, stopped: () => boolean) {
  emit(session, { type: "stream_request_start" });
  for (const chunk of text.match(/.{1,6}/gsu) ?? []) {
    if (stopped()) return;
    emit(session, { type: "text_delta", text: chunk });
    await sleep(60);
  }
}

async function runTurn(session: Session, text: string, images = 0) {
  let stopped = false;
  session.running = { stop: () => (stopped = true) };
  try {
    await sleep(300);
    if (/审批|approve/i.test(text)) {
      await streamText(session, "我需要运行一个命令来检查项目状态。", () => stopped);
      const toolId = `tool-${Date.now()}`;
      const requestId = `approval-${Date.now()}`;
      const args = { command: "git status --short", description: "查看工作区状态" };
      emit(session, { type: "tool_use_start", toolCall: { id: toolId, toolName: "Bash", args } });
      const message = JSON.stringify({
        jsonrpc: "2.0",
        method: "agent/approvalRequest",
        params: {
          requestId,
          sessionId: session.id,
          request: {
            toolName: "Bash",
            description: "运行 shell 命令",
            args,
            riskLevel: "medium",
          },
        },
      });
      const decision = new Promise<boolean>((resolve) =>
        pendingApprovals.set(requestId, { sessionId: session.id, message, resolve }),
      );
      manager.broadcastRaw(message);
      const approved = await decision;
      manager.broadcastRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "agent/approvalResolved",
          params: { requestId, sessionId: session.id, approved },
        }),
      );
      emit(session, {
        type: "tool_result",
        result: approved
          ? { id: toolId, result: " M src/App.tsx\n?? src/new-file.ts" }
          : { id: toolId, error: "用户拒绝了这个操作", isError: true },
      });
      emit(session, { type: "turn_complete", reason: "tool_use" });
      await streamText(
        session,
        approved ? "工作区有 1 个修改、1 个新文件。" : "好的，不运行这个命令。",
        () => stopped,
      );
    } else {
      await streamText(
        session,
        `收到：「${text}」${images ? `和 ${images} 张图片` : ""}。这是开发用 Host 的模拟回复，用来验证流式输出、断线恢复和会话切换。`,
        () => stopped,
      );
    }
    emit(session, { type: "turn_complete", reason: stopped ? "aborted" : "completed" });
  } finally {
    session.running = undefined;
  }
}

function handle(event: Event, ws: Ws) {
  const viewer = event.viewerId ?? "";
  switch (event.type) {
    case "session.list":
      return reply(ws, {
        type: "session.list.ok",
        sessions: sessionList().filter(
          (s) => !Array.isArray(event.cwds) || event.cwds.includes(s.cwd),
        ),
        ...(event.requestId ? { requestId: event.requestId } : {}),
        nextCursor: null,
      });
    case "session.select": {
      selectedByViewer.set(viewer, String(event.sessionId));
      for (const pending of pendingApprovals.values()) {
        if (pending.sessionId === event.sessionId) ws.send(pending.message);
      }
      return reply(ws, { type: "permission.mode", sessionId: event.sessionId, mode: "default" });
    }
    case "session.history": {
      const session = sessions.get(String(event.sessionId));
      return reply(ws, {
        type: "session.history.ok",
        sessionId: event.sessionId,
        events: session?.history ?? [],
      });
    }
    case "session.create": {
      const cwd =
        event.projectId === null
          ? ""
          : (projects.find((p) => p.id === event.projectId)?.path ??
            (typeof event.cwd === "string" ? event.cwd : "/Users/dev/projects/codeshell"));
      const id = `dev-${sessions.size + 1}`;
      sessions.set(id, {
        id,
        title: "新对话",
        cwd,
        updatedAt: Date.now(),
        history: [],
      });
      selectedByViewer.set(viewer, id);
      reply(ws, {
        type: "chat.accepted",
        ...(event.clientRequestId ? { clientRequestId: event.clientRequestId } : {}),
        sessionId: id,
        cwd,
      });
      return reply(ws, { type: "permission.mode", sessionId: id, mode: "default" });
    }
    case "chat.send": {
      const id = String(event.sessionId ?? selectedByViewer.get(viewer) ?? "");
      let session = sessions.get(id);
      if (!session) {
        const fresh = `dev-${sessions.size + 1}`;
        session = {
          id: fresh,
          title: "新对话",
          cwd: "/Users/dev/projects/codeshell",
          updatedAt: Date.now(),
          history: [],
        };
        sessions.set(fresh, session);
      }
      const text = String(event.text ?? "");
      if (session.title === "新对话") session.title = text.slice(0, 20);
      session.history.push(
        line(session.id, { type: "user_message", text, clientMessageId: event.clientMessageId }),
      );
      reply(ws, {
        type: "chat.accepted",
        sessionId: session.id,
        clientMessageId: event.clientMessageId,
      });
      const images = Array.isArray(event.attachments) ? event.attachments.length : 0;
      void runTurn(session, text, images);
      return;
    }
    case "attachment.upload.begin":
      try {
        const ticket = uploads.begin(String(event.deviceId ?? viewer), {
          clientId: String(event.clientId ?? ""),
          name: String(event.name ?? ""),
          mime: String(event.mime ?? ""),
          size: Number(event.size),
        });
        reply(ws, { type: "attachment.upload.ready", ...ticket });
      } catch (error) {
        reply(ws, {
          type: "attachment.upload.failed",
          clientId: event.clientId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    case "approval.respond": {
      const pending = pendingApprovals.get(String(event.approvalId));
      if (!pending || pending.sessionId !== event.sessionId) return;
      pendingApprovals.delete(String(event.approvalId));
      pending.resolve(event.decision === "approve");
      return;
    }
    case "run.stop": {
      const session = sessions.get(String(event.sessionId ?? selectedByViewer.get(viewer)));
      session?.running?.stop();
      return;
    }
    case "room.list":
      return reply(ws, { type: "room.list.ok", rooms: [] });
    case "room.projects":
      return reply(ws, { type: "room.projects.ok", projects });
    case "terminal.list":
      return reply(ws, { type: "terminal.list.ok", enabled: true, terminals: [] });
    case "runtime.models":
      return reply(ws, {
        type: "runtime.models.ok",
        models: [
          {
            key: "codex/gpt-6.1-codex",
            label: "GPT-6.1 Codex",
            provider: "codex",
            kind: "codex",
            maxContextTokens: 400000,
          },
          {
            key: "claude-code/opus",
            label: "Opus（Claude Code）",
            provider: "claude-code",
            kind: "claude-code",
            maxContextTokens: 1000000,
          },
        ],
      });
    default:
      console.log("[dev-host] unhandled", event.type);
  }
}

const started = await manager.start({ host, port, mode: "lan" });
const pairing = manager.createPairingUrl();
console.log(`[dev-host] listening on ${started.url} (state ${stateDir})`);
console.log(`[dev-host] pairing link (one use, 10 min):\n${pairing.url}`);
process.on("SIGINT", async () => {
  await manager.stop();
  process.exit(0);
});
