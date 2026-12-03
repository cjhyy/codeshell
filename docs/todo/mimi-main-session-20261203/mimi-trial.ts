// Executed by run-trial.sh from a private directory directly under packages/pet.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "@cjhyy/code-shell-core";
import { registerProvider } from "@cjhyy/code-shell-core/extension";
import { OpenAIClient } from "../../core/dist/llm/providers/openai.js";
import { createPetModule } from "../src/capability.js";
import { sessionSelectorId } from "../src/disclosure/selector.js";

const [model, scenarioArg, repeatArg, out] = process.argv.slice(2);
const input = readFileSync(0, "utf8");
if (!input) throw new Error("Missing trial connection on stdin.");
const connection = JSON.parse(input) as {
  model: string;
  reasoning?: ConstructorParameters<typeof OpenAIClient>[0]["reasoning"];
  apiKey: string;
};
class TrialClient extends OpenAIClient {
  constructor(...[config, defaults]: ConstructorParameters<typeof OpenAIClient>) {
    super(
      {
        ...config,
        apiKey: connection.apiKey,
        baseUrl: "https://openrouter.ai/api/v1",
        providerKind: "openrouter",
      },
      defaults,
    );
  }
}
registerProvider("trial-openrouter", TrialClient);
const llm = {
  provider: "trial-openrouter",
  model: connection.model,
  maxTokens: 16000,
  ...(connection.reasoning ? { reasoning: connection.reasoning } : {}),
};

const GATEWAY_CAP = {
  button: "link",
  attachments: [],
  maxTextLength: 2000,
  maxAttachments: 1,
  maxAttachmentBytes: 1,
};
const WORKSPACES = [
  { id: "ws-codeshell", name: "codeshell", description: "/Users/me/codeshell" },
  { id: "ws-video", name: "video-download", description: "/Users/me/video-download" },
  { id: "ws-none", name: "未关联项目" },
];
const release = sessionSelectorId("work-release");

function world(source: "wechat" | "desktop") {
  return JSON.stringify({
    currentMessageSource:
      source === "wechat"
        ? { kind: "im-gateway", channel: "wechat" }
        : { kind: "desktop", channel: "mimi" },
    ...(source === "wechat"
      ? {
          currentMessageCapabilities: {
            gatewayReply: { text: true, maxTextLength: 2000, button: "link", attachments: [] },
          },
        }
      : {}),
    localTime: "2026-12-02 周三 18:10 (Asia/Shanghai)",
    defaultWorkSessionModel: "openai/gpt-6.2-sol",
  });
}

type Scenario = { source: "wechat" | "desktop"; text: string; steer?: string };
const SCENARIOS: Record<string, Scenario> = {
  download: {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag 下好告诉我路径",
  },
  continue: { source: "wechat", text: "发布准备那个继续弄，把发布说明补完整，别发布" },
  research: {
    source: "wechat",
    text: "帮我调研一下现在主流的 AI 编程客户端怎么做多会话并行和任务派发，整理成一份对比文档放到 codeshell 项目 docs 下面",
  },
  fresh: { source: "wechat", text: "新开一个 session 重新写一份 0.12 的发布说明，别用之前那个" },
  chat: { source: "wechat", text: "今天好累啊，晚上吃点啥好" },
  vague: { source: "wechat", text: "帮我把那个bug修一下" },
  desktop: {
    source: "desktop",
    text: "帮我在 codeshell 项目里把 README 的安装步骤更新成 bun 的写法",
  },
  steer: {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag",
    steer: "对了，下完顺便转成 mp3",
  },
  "steer-other": {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag",
    steer: "另外帮我查一下明天上海天气",
  },
  "steer-other-work": {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag",
    steer: "再帮我把 codeshell 的 README 安装步骤改成 bun",
  },
  "steer-two": {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag",
    steer: "下完转成 mp3，另外把 codeshell 的 README 安装步骤改成 bun",
  },
  multi: {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag ，另外把 codeshell 的 README 安装步骤改成 bun 的写法",
  },
  compound: {
    source: "wechat",
    text: "帮我把这个视频下载到本地 https://youtu.be/Nk8PVmRfuag ，下完转成 mp3，弄好告诉我路径",
  },
};

interface Delegation {
  workspaceId: string;
  objective: string;
  reusableSessionId?: string;
}
interface PetResults {
  workDelegations?: Delegation[];
  workDelegation?: Delegation;
  hostActions?: { kind: string; payload: { text?: string } }[];
}

async function runSample(sc: Scenario, cwd: string) {
  const engine = new Engine({
    llm,
    settingsScope: "isolated",
    cwd,
    modules: [createPetModule()],
    preset: "mimi",
    sessionStorageDir: join(cwd, "sessions"),
    headless: true,
    maxTurns: 6,
  });
  const sessionId = "mimi-trial";
  const steerId = "trial-follower";
  const steps: string[] = [];
  const calls: unknown[] = [];
  const rounds = new Set<number>();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let injection: "not-requested" | "not-fired" | "rejected" | "queued" | "injected" = sc.steer
    ? "not-fired"
    : "not-requested";
  let pending: Delegation | null = null;
  let pendingAtInjection: Delegation | null = null;
  const errors: string[] = [];
  let pet: PetResults = {};
  let legacy: Delegation | undefined;
  let finalText = "";
  let reason = "runner_error";
  try {
    // Match the replay fixture: host hooks are outside this tool-choice trial.
    (engine as any).hooks.clear();
    const res = await engine.run(sc.text, {
      sessionId,
      kind: "pet",
      behaviorMode: "pet",
      onStream(ev) {
        if ("agentId" in ev && ev.agentId) return;
        if (ev.type === "stream_request_start") {
          rounds.add(ev.turnNumber);
          if (sc.steer && timer === undefined) {
            const message = sc.steer;
            timer = setTimeout(() => {
              const receipt = engine.enqueueSteer(sessionId, message, steerId, steerId);
              injection = receipt.accepted ? "queued" : "rejected";
              steps.push("steer:" + injection);
            }, 1500);
          }
        } else if (ev.type === "steer_injected" && ev.id === steerId) {
          injection = "injected";
          pendingAtInjection = pending;
          steps.push("steer_injected");
        } else if (ev.type === "tool_use_start") {
          steps.push(ev.toolCall.toolName);
          calls.push({ name: ev.toolCall.toolName, args: ev.toolCall.args });
        } else if (ev.type === "tool_result") {
          const { toolName, result, error, isError } = ev.result;
          calls.push({ toolName, result: result ?? error, isError: !!(isError || error) });
          if (toolName === "DelegateWork" && !isError && result?.startsWith("{")) {
            const receipt = JSON.parse(result);
            if (receipt.status === "accepted" && receipt.launchStatus === "pending") {
              pending = {
                workspaceId: receipt.workspace.id,
                objective: receipt.objective,
                ...(receipt.session?.reusableSessionId
                  ? { reusableSessionId: receipt.session.reusableSessionId }
                  : {}),
              };
            }
          }
        } else if (ev.type === "error") {
          errors.push(ev.error);
        }
      },
      profileParams: {
        sessionsRootDir: join(cwd, "sessions"),
        hostActions: ["gatewayReply", "followUpMutation"],
        ...(sc.source === "wechat" ? { gatewayReply: GATEWAY_CAP } : {}),
        workspaces: WORKSPACES,
        reusableSessions: [{ id: release, name: "发布准备", workspaceId: "ws-codeshell" }],
        ledgerContext: JSON.stringify({
          workspaces: WORKSPACES,
          reusableSessions: [
            {
              id: release,
              name: "发布准备",
              workspaceId: "ws-codeshell",
              status: "idle",
              lastResult: "已整理 0.12 发布说明的前半部分，剩余：迁移说明与已知问题。未发布。",
            },
          ],
          longTasks: [],
        }),
        runtimeContext: world(sc.source),
      },
    });
    pet = (res.extensions?.pet ?? {}) as PetResults;
    legacy = res.petWorkDelegation;
    finalText = res.text;
    reason = res.reason;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    await engine.dispose();
  }
  const single = pet.workDelegation ?? legacy;
  return {
    reason,
    errors,
    seconds: (Date.now() - started) / 1000,
    modelCalls: rounds.size,
    steps,
    calls,
    injection,
    pendingAtInjection,
    delegations: pet.workDelegations ?? (single ? [single] : []),
    replies: (pet.hostActions ?? [])
      .filter((a) => a.kind === "gatewayReply")
      .map((a) => a.payload.text),
    finalText,
  };
}

const names = scenarioArg.split(",");
const repeat = Number(repeatArg);
if (
  !Number.isSafeInteger(repeat) ||
  repeat < 1 ||
  new Set(names).size !== names.length ||
  names.some((name) => !Object.hasOwn(SCENARIOS, name))
) {
  throw new Error("Expected distinct known scenarios and a positive integer repeat count.");
}
const fd = openSync(out, "wx", 0o600);
try {
  for (const name of names) {
    for (let run = 0; run < repeat; run++) {
      const cwd = mkdtempSync(join(tmpdir(), "sample-"));
      try {
        const result = await runSample(SCENARIOS[name], cwd);
        const row = { model, scenario: name, run, ...result };
        writeFileSync(
          fd,
          JSON.stringify(row, (_key, value) =>
            typeof value === "string" ? value.replaceAll(connection.apiKey, "[redacted]") : value,
          ) + "\n",
        );
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  }
} finally {
  closeSync(fd);
}
