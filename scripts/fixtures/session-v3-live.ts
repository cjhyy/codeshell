// Invoked in a fresh HOME by smoke-session-v3-live.mjs, never by the unit runner.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AgentServer,
  ChatSessionManager,
  Engine,
  ToolRegistry,
  createClient,
  createInProcessTransport,
  codeShellHome,
  sessionsRoot,
} from "@cjhyy/code-shell-core";
import { resolveConfiguredTextModel } from "@cjhyy/code-shell-core/internal";
import { sessionV3, type SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import { SessionCreation } from "../../packages/desktop/src/main/desktop-host/session-creation.js";
import { ExternalRuntimeService } from "../../packages/desktop/src/main/external-runtime-service.js";
import { getProjectStore } from "../../packages/desktop/src/main/project-store.js";
import { setTrust } from "../../packages/desktop/src/main/trust-store.js";
import { claudeProcessOwner } from "../../packages/desktop/src/host/composition/claude-session-writer.js";
import { ClaudeSessionRoomAgent } from "../../packages/desktop/src/host/rooms/claude-session-agent.js";
import { RoomSessionJournal } from "../../packages/desktop/src/host/rooms/room-journal.js";
import { smokeModelFetch } from "./session-v3-smoke-transport.js";
import { openV3Host, v3Workers, open, itemsList } from "./mobile-v3-host.js";

type Host = Awaited<ReturnType<typeof openV3Host>>;
const [, , kind, mode] = process.argv;
const cwd = process.cwd();
const sessionId = kind === "room" ? "room-smoke" : "smoke-" + kind;
const clientMessageId = randomUUID();
const task = "用工具读 sample.txt，只答内容。";
const answer = randomUUID().slice(0, 8);
const stage = (name: string) => writeSync(3, name + "\n");
function requireCheck(ok: unknown, name: string): asserts ok {
  if (!ok) {
    stage(name);
    throw Error();
  }
}

let engineError: string | undefined;
async function native(host: Host, projectId: string) {
  stage("原生模型配置");
  const { defaults } = JSON.parse(readFileSync(join(codeShellHome(), "settings.json"), "utf8"));
  const { llm } = resolveConfiguredTextModel(cwd, defaults.text);
  const mount = getProjectStore().resolveExactRootSync(cwd);
  requireCheck(mount, "项目挂载");
  stage("原生引擎启动");
  const engine = new Engine({
    cwd,
    llm,
    clientDefaults: {
      fetch: smokeModelFetch(llm, (value) => stage("诊断 " + value)),
      retryMaxAttempts: 1,
    },
    headless: true,
    settingsScope: "isolated",
    sessionStorageDir: sessionsRoot(),
    maxTurns: 3,
    behaviorProfiles: [
      {
        id: "session-smoke",
        disableSessionTitle: true,
        disableHooks: true,
        disableInstructions: true,
        disableMcp: true,
        disableMemoryContext: true,
        disableCapabilityContext: true,
        disableSourcesContext: true,
      },
    ],
  });
  const matches = engine.getCurrentModel() === llm.model;
  if (!matches || mode === "--check") {
    await engine.dispose();
    requireCheck(matches, "引擎替换了指定模型");
    return;
  }
  const [transport, peer] = createInProcessTransport();
  const server = new AgentServer({
    transport,
    ownsBackgroundWakeups: false,
    chatManager: new ChatSessionManager({ runtime: engine.runtime!, engineFactory: () => engine }),
  });
  const client = createClient({ transport: peer });
  let observed = Promise.resolve();
  client.onStreamEvent(({ event }) => {
    if (event.type === "error" && !event.agentId) engineError = event.error;
    observed = observed.then(() => host.observe(sessionId, event, projectId));
  });
  client.onApprovalRequest((id) => void client.approve(id, { approved: false }));
  try {
    stage("原生请求");
    const result = await client.run({
      sessionId,
      task,
      clientMessageId,
      displayText: task,
      cwd,
      captureSessionV2Creation: true,
      behaviorMode: "session-smoke",
      toolAllowlist: ["Read"],
      projectTrusted: true,
      workspaceContext: mount.workspaceContext,
    });
    stage("原生登记");
    await observed;
    return result.reason;
  } finally {
    await server.close();
    client.close();
    await engine.dispose();
  }
}

async function external(host: Host, creation: SessionCreation, runtime: "codex" | "claude-code") {
  const mount = getProjectStore().resolveExactRootSync(cwd)!;
  const service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true }),
    creation,
    registerSession() {},
    releaseSession() {},
    readMainAuthority: () => ({
      projectTrusted: true,
      projectBinding: { projectId: mount.project.id, mainRootId: mount.mainRoot.id },
    }),
    emit: (id, event) => host.methods.liveSource?.publish(id, event),
  });
  try {
    stage("外部运行时启动或登记");
    await service.start({
      creation: { origin: "desktop", settings: {} },
      sessionId,
      cwd,
      kind: runtime,
      ownerWebContentsId: 1,
    });
    stage("外部运行时请求");
    const result = await service.send(
      sessionId,
      { text: task, displayText: task, clientMessageId },
      1,
    );
    return result.reason;
  } finally {
    await service.stop(sessionId);
  }
}

async function room(host: Host, creation: SessionCreation) {
  stage("房间登记");
  const meta: RoomMeta = {
    id: "smoke",
    name: "Smoke",
    cwd,
    kind: "claude-code",
    permissionMode: "default",
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  await creation.room(meta);
  if (mode === "--check") return;
  let failed = false;
  const journal = new RoomSessionJournal({
    sessionId,
    root: sessionsRoot(),
    publish: (event) => host.methods.liveSource?.publish(sessionId, event),
    failed: () => {
      failed = true;
    },
  });
  const agent = new ClaudeSessionRoomAgent(
    meta,
    async () => ({
      options: {
        registry: new ToolRegistry({ builtinTools: [] }),
        presetRules: [],
        projectTrusted: true,
        visibility: { cwd, host: "desktop", hasGoal: false, isSubAgent: false },
        providerLaunch: { command: "claude" },
      },
      assertCurrent() {},
      release() {},
    }),
    claudeProcessOwner(join(codeShellHome(), "rooms"), {
      id: meta.id,
      currentId: () => meta.claudeSessionId,
    }),
    { cancelRoom: () => 0, respond: () => false },
    () => {},
    undefined,
    journal,
  );
  agent.start();
  try {
    stage("房间请求");
    const delivery = await agent.submitTurn(
      { text: task, clientMessageId, attachments: [] },
      {
        signal: AbortSignal.timeout(120_000),
        async authorize() {},
        handoff() {},
        confirmThread(id) {
          meta.claudeSessionId = id;
        },
        emit() {},
      },
    );
    while (agent.isBusy()) await sleep(50);
    journal.flush();
    requireCheck(!failed, "房间日志写入");
    return delivery === "accepted" ? "completed" : delivery;
  } finally {
    await agent.stopAndWait(5000);
  }
}

async function verify(host: Host) {
  const address = { hostId: host.hostId, sessionId };
  stage("sessions/open");
  const page = sessionV3[open].result.parse(
    await host.direct(open, {
      ...address,
      initialTurnsPage: { itemsView: "summary" },
    }),
  );
  stage("items/list");
  const items: SessionItem[] = [];
  let cursor: string | undefined;
  do {
    const list = sessionV3[itemsList].result.parse(
      await host.direct(itemsList, {
        ...address,
        cursor,
      }),
    );
    items.push(...list.data);
    cursor = list.nextCursor;
  } while (cursor);
  const [turn] = page.turns;
  const reply = items.find((i) => i.turnId === turn?.turnId && i.itemId === turn.finalAgentItemId);
  const tools = items.filter(
    (i) =>
      i.type === "toolCall" ||
      i.type === "commandExecution" ||
      i.type === "fileRead" ||
      i.type === "mcpToolCall",
  );
  const problems: string[] = [];
  if (page.turns.length !== 1 || items.some((i) => i.turnId !== turn?.turnId))
    problems.push("输入与输出未归入同一轮");
  if (turn?.status !== "completed" || !turn.endOrdinal) problems.push("轮未正常结束");
  if (!items.some((i) => i.type === "userMessage" && i.text.text === task))
    problems.push("缺少用户输入");
  if (!items.some((i) => i.type === "agentMessage" && i.text.text.trim())) problems.push("无正文");
  if (reply?.type !== "agentMessage" || !reply.text.text.trim()) problems.push("缺少终答");
  if (!tools.length) problems.push("缺少工具条目");
  else if (!tools.some((i) => i.status === "completed" && !i.isError && !i.unfinished))
    problems.push("工具未完成");
  if (reply?.type !== "agentMessage" || !reply.text.text.includes(answer))
    problems.push("终答未读回文件内容");
  const states = page.turns.map((t) => t.status).join(",");
  const types = items.map((i) => i.type).join(",");
  stage("诊断 " + states + " / " + types);
  if (problems.length) {
    const notice = items.find((i) => i.type === "notice" && i.notice === "error");
    if (notice?.type === "notice" && engineError && notice.text.text === engineError)
      problems.push("notice 与引擎错误一致");
    if (
      turn?.reason &&
      [
        "model_error",
        "replay_incomplete",
        "max_turns",
        "prompt_too_long",
        "aborted_streaming",
        "aborted_tools",
      ].includes(turn.reason)
    )
      problems.push(turn.reason);
    requireCheck(false, problems.join("、"));
  }
}

async function main() {
  const root = process.env.TMPDIR!;
  requireCheck(
    ["--live", "--check"].includes(mode!) &&
      cwd === join(root, "workspace") &&
      process.env.HOME === join(root, "home") &&
      codeShellHome() === join(root, "home", ".code-shell"),
    "隔离失败",
  );
  stage("Host 启动");
  writeFileSync("sample.txt", answer + "\n", { flag: "wx" });
  const project = await getProjectStore().createFromPath(cwd);
  await setTrust(cwd, "trusted");
  const host = await openV3Host(v3Workers(import.meta.dirname));
  try {
    const creation = new SessionCreation((input) =>
      host.db.request("session-v2/commitCreation", input),
    );
    if (kind !== "native") {
      const cli = kind === "codex" ? "codex" : "claude";
      const args = kind === "codex" ? ["login", "status"] : ["auth", "status"];
      const auth = spawnSync(cli, args, { stdio: "ignore", timeout: 15000 });
      requireCheck(auth.status === 0, "CLI 未安装或未登录");
    }
    const reason =
      kind === "native"
        ? await native(host, project.id)
        : kind === "room"
          ? await room(host, creation)
          : mode === "--live" && (kind === "codex" || kind === "claude-code")
            ? await external(host, creation, kind)
            : undefined;
    if (mode === "--live") {
      await verify(host);
      requireCheck(reason === "completed", "运行未正常结束");
    }
  } finally {
    await host.close();
  }
  stage(mode === "--live" ? "通过" : "准备就绪");
}

await main().then(
  () => process.exit(0),
  () => process.exit(1),
);
