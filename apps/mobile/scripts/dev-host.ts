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
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteHostManager } from "../../../packages/server/src/mobile-remote/remote-host-manager.ts";
import { TrustedDeviceStore } from "../../../packages/server/src/mobile-remote/trusted-device-store.ts";
import { MobileUploadService } from "../../../packages/server/src/mobile-remote/mobile-upload-service.ts";

type Ws = { send(data: string): void; readyState: number; OPEN: number };
type Event = Record<string, unknown> & { type: string; deviceId?: string; viewerId?: string };

import { demoReader, addEvent, type DemoSession as Session } from "./dev-work.ts";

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
  const events: Session["events"] = [];
  for (const [user, assistant] of turns) {
    events.push(line({ type: "session_user_message", text: user }));
    events.push(line({ type: "stream_request_start" }));
    events.push(line({ type: "text_delta", text: assistant }));
    events.push(line({ type: "turn_complete", reason: "completed" }));
  }
  sessions.set(id, {
    id,
    title,
    cwd,
    updatedAt: Date.now() - ageMinutes * 60_000,
    events,
    ...runtime,
  });
}

function line(event: Record<string, unknown>) {
  return event as Session["events"][number];
}

addSession("修复登录页样式", "/fixture/projects/web-app", 3, [
  [
    "登录按钮在手机上被键盘挡住了",
    "我看了一下 `LoginForm.tsx`，键盘弹出时没有调整布局。已经改成随键盘上移。",
  ],
]);
addSession("整理发布清单", "/fixture/projects/codeshell", 95, [
  ["列一下这次发版要做的事", "1. 更新版本号\n2. 重新生成锁文件\n3. 跑完整测试\n4. 打 tag"],
]);

// A CodeShell-managed Codex session, for checking that picking a native model from it
// opens a new native session and carries the draft over.
addSession(
  "Codex 重构测试",
  "/fixture/projects/codeshell",
  30,
  [["把这个模块拆成两个文件", "已拆成 `parser.ts` 和 `runner.ts`。"]],
  { provider: "codex", model: "gpt-6.1-codex" },
);

// A completed text tool makes the collapsed transcript usable in the simulator.
const release = sessions.get("dev-2")!;
release.events.push(
  line({
    type: "tool_use_start",
    toolCall: { id: "dev-read-checklist", toolName: "Read", args: { file_path: "CHANGELOG.md" } },
  }),
  line({
    type: "tool_result",
    result: {
      id: "dev-read-checklist",
      result: "发布日期待确认。版本号、变更记录和测试报告已整理。",
    },
  }),
  line({ type: "turn_complete", reason: "completed" }),
);
// Opt in to a list that spans several viewports and a searchable project chooser.
if (process.env.DEV_HOST_LONG_LIST === "1") {
  for (let i = 1; i <= 32; i++) {
    addSession(
      "滚动测试 " + i,
      "/fixture/projects/" + (i < 26 ? "web-app" : "fixture-" + i),
      200 + i,
      [["消息 " + i, "测试历史内容"]],
    );
  }
}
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
  workspace: { path: "/fixture/projects/web-app", settingsScope: "local", skillDirectories: [] },
  defaults: { text: "sol", auxText: "", permissionMode: "default" } as {
    text?: string;
    auxText?: string;
    permissionMode: string;
  },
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
  if (process.env.DEV_HOST_DROP_MIMI_PUSH === "1") return;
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
  cwd: "/fixture/projects/web-app",
  lastActiveAt: Date.now() - 12 * 60_000,
  latest: { role: "assistant", text: "登录页在窄屏下的按钮间距已调整。" },
};
const externalSessions = [
  sampleClaudeSession,
  {
    source: "codex",
    sessionId: "demo-codex-download",
    title: "整理构建产物",
    cwd: "/fixture/projects/codeshell",
    lastActiveAt: Date.now() - 5 * 60_000,
    latest: { role: "assistant", text: "发布清单已保存到 dist/release.txt。" },
  },
];
// Read-only transcripts use the same reader as a paired computer. The demo
// only records synthetic rooms in memory and never runs an external CLI.
function demoRoom(item: (typeof externalSessions)[number]) {
  const room = {
    id: item.sessionId,
    sessionId: item.sessionId,
    name: item.title,
    kind: item.source === "claude" ? ("claude-code" as const) : ("codex" as const),
    cwd: item.cwd,
    createdAt: item.lastActiveAt,
    lastActiveAt: item.lastActiveAt,
    permissionMode: "default" as const,
    observing: true,
    open: false,
  };
  const id = "room-" + room.id;
  sessions.set(id, {
    id,
    cwd: room.cwd,
    title: room.name,
    provider: room.kind,
    updatedAt: room.lastActiveAt,
    surface: "room",
    events: [
      line({ type: "session_user_message", text: room.name }),
      line({ type: "stream_request_start" }),
      line({ type: "text_delta", text: item.latest.text }),
      line({ type: "turn_complete", reason: "completed" }),
    ],
  });
  return room;
}
const rooms = externalSessions.map(demoRoom);
sessions.set(mimiChat.petSessionId, {
  id: mimiChat.petSessionId,
  title: "Mimi",
  cwd: "",
  updatedAt: Date.now(),
  events: [],
  surface: "mimi",
});
let appearance = "mimi-sprite";
const sampleFiles = [
  ["release.txt", "Release checklist\n"],
  [
    "CHANGELOG.md",
    "# 移动端更新\n\n## 会话\n- 按来源查看外部记录\n- 查找已加载的对话内容\n\n## 项目文件\n- 在手机上搜索、预览和保存文件\n",
  ],
  ["checks.json", JSON.stringify({ build: "preview", checks: ["mobile", "panels"] }, null, 2)],
].map(([name, content], i) => ({
  name,
  path: "dist/" + name,
  bytes: Buffer.from(content),
  modifiedAt: Date.now() - i * 86400000,
}));
sampleFiles.push({
  name: "mimi.png",
  path: "dist/mimi.png",
  bytes: readFileSync(new URL("../assets/mimi-avatars/mimi.png", import.meta.url)),
  modifiedAt: Date.now() - 3600000,
});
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
    if (path === "/api/v1/mobile-workbench/external-sessions" && request.method === "GET") {
      const source = url.searchParams.get("source");
      return send({
        enabled: true,
        sessions: externalSessions.filter((s) => s.source === source),
        next: null,
      });
    }
    if (path === "/api/v1/mobile-workbench/mimi" && request.method === "GET")
      return send({ appearance, sessionId: mimiChat.petSessionId, attachments: true });
    if (global && path === "/api/v1/configuration/mimi") {
      if (request.method === "PUT") {
        const field = await readBody(request);
        if (
          field.id === "presence.appearance" &&
          field.expected === appearance &&
          ["mimi-sprite", "maki-sprite", "shiro-sprite"].includes(field.value)
        )
          appearance = field.value;
      }
      return send({
        fields: [
          {
            id: "presence.appearance",
            label: "桌面角色",
            group: "外观",
            kind: "choice",
            value: appearance,
            options: ["Mimi", "Shiro", "Maki"].map((label) => ({
              label,
              value: label.toLowerCase() + "-sprite",
            })),
          },
        ],
      });
    }
    if (path === "/api/v1/mobile-workbench/tasks")
      return send({
        schemaVersion: 1,
        tasks: [],
        partial: false,
        truncated: false,
        refreshedAt: Date.now(),
      });
    if (path === "/api/v1/panels") return send({ panels: [] });
    if (path === "/api/v1/files") {
      const folder = url.searchParams.get("path");
      return send({
        path: folder,
        truncated: false,
        files:
          folder === "dist"
            ? sampleFiles.map(({ name, path, bytes, modifiedAt }) => ({
                name,
                path,
                modifiedAt,
                size: bytes.length,
                kind: "file",
              }))
            : [{ name: "dist", path: "dist", kind: "directory", size: 0 }],
      });
    }
    if (path === "/api/v1/files/content") {
      const match = sampleFiles.find((file) => file.path === url.searchParams.get("path"));
      if (match) {
        const { bytes, name, path: relativePath } = match;
        const image = name.endsWith(".png");
        if (url.searchParams.get("preview") === "true")
          return send({
            name,
            path: relativePath,
            size: bytes.length,
            ...(image
              ? { kind: "image", mime: "image/png" }
              : { kind: "text", content: bytes.toString("utf8"), truncated: false }),
          });
        response.writeHead(200, {
          "content-type": image ? "image/png" : "application/octet-stream",
          "content-length": bytes.length,
        });
        response.end(bytes);
        return true;
      }
    }
    if (path === "/api/v1/mobile-workbench/recent-sessions" && request.method === "GET") {
      const refreshedAt = Date.now();
      return send({
        nativeSessions: sessionList().slice(0, 30),
        external: {
          sinceDays: 1,
          refreshedAt,
          sources: { claude: { enabled: true }, codex: { enabled: true } },
          sessions: externalSessions,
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
    if (
      (path === "/api/v1/mobile-workbench/mimi" ||
        path === "/api/v1/mobile-workbench/mimi/attachments") &&
      request.method === "POST"
    ) {
      const { message, clientMessageId, attachments: uploads } = await readBody(request);
      const attachments = Array.isArray(uploads)
        ? uploads.map(({ kind, name, mimeType }, index) => ({
            kind,
            name,
            mime: mimeType,
            path: "demo/mimi/" + index,
          }))
        : [];
      const id = typeof clientMessageId === "string" ? clientMessageId : `mobile-${Date.now()}`;
      addMimiChatRows([
        { id, who: "you", kind: "text", text: String(message), from: "phone", attachments },
      ]);
      setTimeout(
        () =>
          addMimiChatRows([
            {
              id: `reply:${id}`,
              who: "mimi",
              kind: "text",
              text: attachments.length
                ? "演示电脑收到了 " + attachments.length + " 个附件"
                : "演示电脑收到了你的消息：" + String(message).slice(0, 200),
              answers: id,
            },
          ]),
        600,
      );
      return send({ accepted: true });
    }
    if (path === "/api/v1/usage/providers") return send([]);
    if (path === "/api/v1/usage/history")
      return send({
        totalTokens: 15200,
        promptTokens: 12000,
        completionTokens: 3200,
        cacheReadTokens: 0,
        apiRequests: 4,
        cliTurns: 2,
        unknownUsageRequests: 0,
        partial: false,
        capturedAt: Date.now(),
      });
    if (global && path === "/api/v1/configuration/permissions" && request.method === "PUT") {
      const { mode } = await readBody(request);
      if (["plan", "default", "acceptEdits", "bypassPermissions"].includes(mode))
        configuration.defaults.permissionMode = mode;
      return send(configuration);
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
  sessionRead: demoReader(
    sessions,
    projects,
    runTurn,
    (id) => [...pendingApprovals.values()].filter((p) => p.sessionId === id).length,
  ),
  webApi,
  uploads,
  nativeModelSelection: true,
  roomCreate: true,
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
  addEvent(session, line(event));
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
    .filter((s) => !s.surface)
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
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 6) {
    const chunk = chars.slice(i, i + 6).join("");
    if (stopped()) return;
    emit(session, { type: "text_delta", text: chunk });
    await sleep(60);
  }
}

async function runTurn(session: Session, text: string, images = 0) {
  let stopped = false;
  session.running = { stop: () => (stopped = true) };
  try {
    await sleep(process.env.DEV_HOST_QUEUE_CHECK === "1" && text === "先处理第一条" ? 4500 : 300);
    if (text.includes("审批") || text.toLowerCase().includes("approve")) {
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

// The terminal is an echo-only test double. Never execute input on the dev machine.
const terminals = new Map<
  string,
  { id: string; title: string; cwd: string; pid: number; origin: "remote" }
>();
function handle(event: Event, ws: Ws) {
  const viewer = event.viewerId ?? "";
  switch (event.type) {
    case "session.select": {
      selectedByViewer.set(viewer, String(event.sessionId));
      for (const pending of pendingApprovals.values()) {
        if (pending.sessionId === event.sessionId) ws.send(pending.message);
      }
      return reply(ws, { type: "permission.mode", sessionId: event.sessionId, mode: "default" });
    }
    case "session.create": {
      const project = projects.find((p) => p.id === event.projectId);
      const rootId = project ? "root-" + project.id : undefined;
      if ((event.projectId !== null && !project) || (event.rootId && event.rootId !== rootId))
        return reply(ws, {
          type: "error",
          clientRequestId: event.clientRequestId,
          message: "Project unavailable",
        });
      const cwd = project?.path ?? "";
      const id = `dev-${sessions.size + 1}`;
      sessions.set(id, {
        id,
        title: "新对话",
        cwd,
        updatedAt: Date.now(),
        events: [],
      });
      selectedByViewer.set(viewer, id);
      reply(ws, {
        type: "chat.accepted",
        ...(event.clientRequestId ? { clientRequestId: event.clientRequestId } : {}),
        sessionId: id,
        cwd: project?.path ?? null,
        projectId: project?.id ?? null,
        ...(rootId ? { rootId } : {}),
      });
      return reply(ws, { type: "permission.mode", sessionId: id, mode: "default" });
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
    case "session-v2/rooms/create": {
      const project = projects.find((p) => p.path === event.cwd);
      const requestId = String(event.requestId);
      if (
        !project ||
        !["codex", "claude-code"].includes(String(event.kind)) ||
        event.permissionMode !== "default"
      )
        return manager.sendToViewer(viewer, {
          type: "session-v2/rooms/error",
          requestId,
          message: "演示电脑只能在示例项目中创建默认权限的会话。",
        });
      const codex = event.kind === "codex";
      const item = {
        source: codex ? "codex" : "claude",
        sessionId: "demo-" + crypto.randomUUID(),
        title: (codex ? "Codex" : "Claude Code") + " · " + project.name,
        cwd: project.path,
        lastActiveAt: Date.now(),
        latest: { role: "assistant", text: "已创建演示会话。本次操作没有启动真实的 CLI。" },
      };
      const room = demoRoom(item);
      externalSessions.unshift(item);
      rooms.unshift(room);
      manager.sendToViewer(viewer, { type: "session-v2/rooms/list/ok", rooms });
      return manager.sendToViewer(viewer, {
        type: "session-v2/rooms/opened",
        requestId,
        roomId: room.id,
        status: "observing",
        permissionMode: room.permissionMode,
      });
    }
    case "session-v2/rooms/cli/openSession": {
      const room = rooms.find(
        (r) => r.kind === event.kind && r.cwd === event.cwd && r.sessionId === event.sessionId,
      );
      if (!room || event.view !== true) return;
      return manager.sendToViewer(viewer, {
        type: "session-v2/rooms/cli/opened",
        roomId: room.id,
        sessionId: room.sessionId,
        requestId: String(event.requestId),
        status: "observing",
      });
    }
    case "session-v2/rooms/cli/takeOver":
      return manager.sendToViewer(viewer, {
        type: "session-v2/rooms/error",
        roomId: String(event.roomId),
        requestId: String(event.requestId),
        message: "演示电脑仅支持查看外部会话。",
      });
    case "session-v2/rooms/list":
      return manager.sendToViewer(viewer, { type: "session-v2/rooms/list/ok", rooms });
    case "session-v2/rooms/projects":
      return manager.sendToViewer(viewer, { type: "session-v2/rooms/projects/ok", projects });
    case "terminal.list":
      return reply(ws, {
        type: "terminal.list.ok",
        enabled: true,
        terminals: [...terminals.values()],
      });
    case "terminal.open": {
      const project = projects.find((p) => p.id === event.projectId);
      const terminal = event.terminalId
        ? terminals.get(String(event.terminalId))
        : project && {
            id: "term:remote::" + crypto.randomUUID(),
            title: project.name,
            cwd: project.path,
            pid: 0,
            origin: "remote" as const,
          };
      if (!terminal) return;
      terminals.set(terminal.id, terminal);
      return reply(ws, {
        type: "terminal.opened",
        requestId: event.requestId,
        terminal,
        replay: "demo $ ",
      });
    }
    case "terminal.input":
      if (terminals.has(String(event.terminalId)) && !event.reply)
        reply(ws, { type: "terminal.data", terminalId: event.terminalId, data: event.data });
      return;
    case "terminal.kill":
      if (terminals.delete(String(event.terminalId)))
        reply(ws, { type: "terminal.exit", terminalId: event.terminalId, exitCode: 0 });
      return;
    case "terminal.detach":
      return;
    case "runtime.models":
      return reply(ws, {
        type: "runtime.models.ok",
        ...(event.requestId && { requestId: event.requestId }),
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
