import { createHmac, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import {
  expandPluginCommandBody,
  scanPluginCommands,
  type MobileComposerCatalog,
  type MobileCommandIntent,
} from "@cjhyy/code-shell-core";
import { mobileTurnModels } from "./native-model.js";
import { ComposerProposals, type ComposerRequest } from "./composer-mode.js";
import { readSkillInventory } from "@cjhyy/code-shell-host";
import type { OrchestratorCtx } from "./handle-client-event.js";
import type { SessionInputDispatchContext } from "./dispatch-session-input.js";

type Viewer = { viewerId: string; deviceId: string };
type Scope = Viewer & { sessionId: string };
type Command = NonNullable<MobileComposerCatalog["commands"]>[number];
const secret = randomBytes(32);

// Never put a path, body, authority stamp or a raw configuration hash on the wire.
export function composerRevision(...fields: unknown[]) {
  return createHmac("sha256", secret).update(JSON.stringify(fields)).digest("hex");
}

export async function nativeComposerScope(ctx: SessionInputDispatchContext, scope: Scope) {
  const { viewerId, deviceId, sessionId } = scope;
  const bridge = ctx.getBridge();
  const commands = ctx.externalCommands;
  if (!commands || !bridge) throw Error("原生会话不可用。");
  const selected = commands.captureSelectedAuthority(viewerId, deviceId, sessionId);
  const authorized = await commands.authorizeNative(viewerId, deviceId, sessionId);
  const assertCurrent = () => {
    if (ctx.getBridge() !== bridge) throw Error("运行环境已改变。");
    selected.assertCurrent();
    authorized.assertCurrent();
  };
  assertCurrent();
  return {
    bridge,
    cwd: authorized.cwd,
    mainRoot: authorized.mainRoot,
    revision: composerRevision(
      viewerId,
      deviceId,
      sessionId,
      selected.key,
      authorized.stamp,
      authorized.cwd,
    ),
    assertCurrent,
  };
}

type NativeScope = Awaited<ReturnType<typeof nativeComposerScope>>;

function models(scope: NativeScope, sessionId: string) {
  scope.assertCurrent();
  const choices = mobileTurnModels(sessionId, scope.cwd).map(
    ({ fingerprint, turnFingerprint, ...model }) => ({
      model: { ...model, revision: composerRevision(scope.revision, model, fingerprint) },
      turnFingerprint,
    }),
  );
  scope.assertCurrent();
  return choices;
}

export function verifyTurnModel(
  scope: NativeScope,
  sessionId: string,
  choice: import("@cjhyy/code-shell-core").MobileTurnModel,
) {
  const selected = models(scope, sessionId).find(
    ({ model: m }) =>
      m.id === choice.id && m.revision === choice.revision && m.efforts.includes(choice.effort),
  );
  if (!selected) throw Error("模型或推理强度已改变，请重新选择。");
  return { id: choice.id, effort: choice.effort, expectedFingerprint: selected.turnFingerprint };
}

// Skill bodies have different placeholders than plugin commands. Insert
// arguments once, literally, and stop before a repeated argument can expand
// an otherwise small skill into an unbounded string.
function expandSkill(content: string, filePath: string, args: string) {
  const variables = /\$ARGUMENTS|\{args\}|\$\{(?:CODESHELL|CLAUDE)_SKILL_DIR\}/g;
  let size = content.length,
    used = false;
  const directory = dirname(filePath);
  const prompt = content.replace(variables, (token) => {
    const argument = token === "$ARGUMENTS" || token === "{args}";
    used ||= argument;
    const value = argument ? args : directory;
    size += value.length - token.length;
    if (size > 512 * 1024) throw Error("技能参数过长。");
    return value;
  });
  return args && !used ? prompt + "\n\n" + args : prompt;
}

// Core memoizes plugin definitions until the registry is rescanned. A changed
// file cannot republish an old body under a fresh revision in the interim.
const pluginFiles = new WeakMap<object, string>();
function discover({ cwd, revision, assertCurrent }: NativeScope) {
  assertCurrent();
  const { skills, disabledPlugins } = readSkillInventory(cwd, { refresh: true });
  const entries = new Map<string, { item: Command; expand(args: string): string } | null>();
  function add(
    name: string,
    title: string,
    description: string,
    source: string,
    path: string,
    body: string,
    expand: (args: string) => string,
  ) {
    if (
      !name ||
      /[\s/\0]/u.test(name) ||
      name.length > 150 ||
      !body.trim() ||
      body.length > 256 * 1024
    )
      return;
    const command = "/" + name;
    const key = command.toLowerCase();
    // Desktop /compact is a maintenance query, never an expanded chat prompt.
    if (key === "/compact" || (key === "/loop" && source !== "内置指令")) return;
    if (entries.has(key)) {
      entries.set(key, null);
      return;
    }
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file?.isFile()) return;
    entries.set(key, {
      item: {
        command,
        name: title,
        description: (description.trim() || title).slice(0, 320),
        source,
        revision: composerRevision(revision, command, source, path, file.ino, file.mtimeMs, body),
      },
      expand,
    });
  }
  for (const plugin of scanPluginCommands()) {
    if (disabledPlugins.includes(plugin.pluginName)) continue;
    const file = statSync(plugin.filePath, { throwIfNoEntry: false });
    if (!file?.isFile()) continue;
    const stamp = JSON.stringify([file.ino, file.mtimeMs, file.ctimeMs, file.size]);
    if (pluginFiles.has(plugin) && pluginFiles.get(plugin) !== stamp) continue;
    pluginFiles.set(plugin, stamp);
    add(
      plugin.name,
      plugin.pluginName,
      plugin.description,
      "插件指令",
      plugin.filePath,
      plugin.body,
      (args) => expandPluginCommandBody(plugin.body, args),
    );
  }
  for (const { enabled, definition: skill } of skills) {
    if (!enabled) continue;
    const { name, content, filePath, description, source } = skill;
    const label = {
      project: "项目技能",
      user: "个人技能",
      plugin: "插件技能",
      "panel-app": "面板技能",
    }[source];
    add(name, name, description, label, filePath, content, (args) =>
      expandSkill(content, filePath, args),
    );
    if (source === "project" && name === "loop-mode")
      add("loop", "循环任务", description, "内置指令", filePath, content, (args) => {
        return [
          "Handle the following CodeShell standalone /loop command.",
          "This is not Goal mode. Do not create, modify or resume a Goal.",
          expandSkill(content, filePath, args),
          ("Original command: /loop " + args).trim(),
        ].join("\n\n");
      });
  }
  assertCurrent();
  return Array.from(entries.values())
    .filter((x) => x !== null)
    .slice(0, 128);
}

export function expandComposerCommand(
  scope: NativeScope,
  intent: MobileCommandIntent,
  text: string,
) {
  const command = discover(scope).find(
    ({ item }) => item.command === intent.name && item.revision === intent.revision,
  );
  if (
    !command ||
    text.split(/\s/, 1)[0] !== intent.name ||
    text.length > 8192 ||
    text.includes("\0")
  )
    throw Error("指令已失效。");
  const prompt = command.expand(text.slice(intent.name.length).trim());
  if (!prompt.trim() || prompt.length > 512 * 1024) throw Error("指令无效。");
  return prompt;
}

class DesktopOnlyApproval extends Error {}

export async function answerComposer(
  ctx: OrchestratorCtx,
  event: ComposerRequest,
  isMimiSession: (id: string) => boolean,
) {
  const { target, requestId, viewerId, deviceId } = event;
  let catalog: MobileComposerCatalog = { target };
  let selection: Pick<NativeScope, "assertCurrent"> | undefined;
  try {
    if (event.type === "composer.read") workProposals(ctx.remote).revoke(viewerId);
    if (target.kind !== "work" || isMimiSession(target.id)) throw Error("只读会话");
    if (event.type === "composer.read" && ctx.readColdGoal) {
      try {
        selection = ctx.externalCommands?.captureSelectedAuthority(viewerId, deviceId, target.id);
        catalog.goalInput = await readGoalInput(ctx, { viewerId, deviceId, sessionId: target.id });
      } catch {
        /* An unavailable Goal does not disable other composer capabilities. */
      }
    }
    const scope = await nativeComposerScope(ctx, { viewerId, deviceId, sessionId: target.id });
    selection = scope;
    if (event.type === "composer.read") {
      try {
        catalog.commands = discover(scope).map(({ item }) => item);
      } catch {
        scope.assertCurrent();
      }
      try {
        catalog.models = models(scope, target.id).map(({ model }) => model);
      } catch {
        scope.assertCurrent();
      }
      // Only elide lists we just authorized and recomputed for this viewer.
      // A revision is never a grant and never substitutes for a live proposal.
      if (catalog.commands || catalog.models) {
        catalog.optionsRevision = composerRevision(scope.revision, catalog.commands, catalog.models);
        if (catalog.optionsRevision === event.optionsRevision) {
          delete catalog.commands;
          delete catalog.models;
        }
      }
    }
    catalog.approval = await workApproval(ctx, event, scope);
  } catch (cause) {
    if (
      event.type === "composer.setMode" &&
      ctx.remote.hasAuthenticatedViewer(viewerId, deviceId)
    ) {
      ctx.remote.sendToViewer(viewerId, {
        type: "composer.result",
        requestId,
        catalog,
        error: cause instanceof Error ? cause.message : "无法更改批准方式。",
      });
      return;
    }
    try {
      // Only for the Session this viewer has selected; others learn nothing.
      const commands = ctx.externalCommands!;
      selection = commands.captureSelectedAuthority(viewerId, deviceId, target.id);
      catalog.approvalBlocked =
        cause instanceof DesktopOnlyApproval || commands.isExternal(target.id, viewerId)
          ? "desktopOnly"
          : "busy";
    } catch {
      /* No selection, no reason. */
    }
  }
  try {
    selection?.assertCurrent();
  } catch {
    catalog = { target };
  }
  if (ctx.remote.hasAuthenticatedViewer(viewerId, deviceId))
    ctx.remote.sendToViewer(viewerId, { type: "composer.result", requestId, catalog });
}

const proposals = new WeakMap<object, ComposerProposals>();
export function workProposals(remote: object) {
  let book = proposals.get(remote);
  if (!book) {
    book = new ComposerProposals();
    proposals.set(remote, book);
  }
  return book;
}

async function workApproval(ctx: OrchestratorCtx, event: ComposerRequest, scope: NativeScope) {
  const {
    target: { id },
    viewerId,
    deviceId,
  } = event;
  const book = workProposals(ctx.remote);
  const read = async () => {
    const settings = await ctx.admitRun?.({ sessionId: id, version: 3, requested: {} });
    scope.assertCurrent();
    const stored = settings?.admission.registration ? settings.admission : undefined;
    const mode = stored?.permissionMode ?? ctx.mobilePermissionModes.get(id) ?? "default";
    if (mode !== "default" && mode !== "acceptEdits" && mode !== "bypassPermissions")
      throw new DesktopOnlyApproval("这个会话的批准方式只能在电脑上更改。");
    const stamp = stored
      ? composerRevision(scope.revision, stored.registration, stored.settingsRevision) : scope.revision;
    return { mode, stamp, stored };
  };
  const check = async () => {
    const pending = await ctx.pendingApprovals.pendingSessions?.([id]);
    scope.assertCurrent();
    if (
      !pending ||
      pending.includes(id) ||
      !ctx.remote.hasAuthenticatedViewer(viewerId, deviceId) ||
      ctx.getBridge()?.isSessionRunning?.(id) !== false ||
      !ctx.canChangeComposerMode?.(id, scope.cwd, scope.mainRoot) ||
      !ctx.confirmComposerMode
    )
      throw Error("当前会话忙碌、有待审批操作或不可更改权限。");
  };
  let reviewed = await read();
  const from = reviewed.mode;
  if (event.type === "composer.setMode") book.consume(event, from, reviewed.stamp);
  await check();
  if (event.type === "composer.setMode") {
    if (
      event.mode !== "default" &&
      from !== "bypassPermissions" &&
      !(await ctx.confirmComposerMode!(id, scope.cwd, event.mode))
    )
      throw Error("电脑未批准更改。");
    const verified = await nativeComposerScope(ctx, { viewerId, deviceId, sessionId: id });
    await check();
    verified.assertCurrent();
    const latest = await read();
    if (latest.mode !== from || latest.stamp !== reviewed.stamp || verified.revision !== scope.revision)
      throw Error("会话或权限已改变。");
    await check();
    if (reviewed.stored) {
      if (!ctx.commitComposerMode) throw Error("电脑尚不支持保存批准方式。");
      await ctx.commitComposerMode({ sessionId: id, admission: reviewed.stored, mode: event.mode });
    } else {
      // A pre-registration draft has no row yet.
      ctx.mobilePermissionModes.set(id, event.mode);
      ctx.broadcastDesktopSessionSettings({ sessionId: id, permissionMode: event.mode });
      ctx.sendSelectedMobilePermissionModes();
    }
    reviewed = await read();
    if (reviewed.mode !== event.mode) throw Error("批准方式已改变，请重新确认。");
  }
  return book.issue(event, reviewed.mode, reviewed.stamp);
}

// Version the reviewed Goal together with the authenticated selection. The client
// cannot supply budgets, an arbitrary owner, or a second, hidden task.
export async function readGoalInput(ctx: SessionInputDispatchContext, scope: Scope) {
  const { viewerId, deviceId, sessionId } = scope;
  const commands = ctx.externalCommands;
  if (!commands || !ctx.readColdGoal) throw Error("当前会话不支持创建目标。");
  const selection = commands.captureSelectedAuthority(viewerId, deviceId, sessionId);
  const external = commands.isExternal(sessionId, viewerId, selection.fresh);
  const grant = external
    ? await commands.goalOwner(viewerId, deviceId, sessionId)
    : await commands.authorizeNative(viewerId, deviceId, sessionId);
  const { goal: value, external: storedExternal } = await ctx.readColdGoal(sessionId);
  selection.assertCurrent();
  grant.assertCurrent();
  if (
    storedExternal !== external ||
    !value?.ok ||
    value.openQuestion ||
    ("waitingForUser" in value && value.waitingForUser)
  )
    throw Error("请先处理当前目标的提问。");
  const current =
    value.goal === null
      ? null
      : value.goal && value.goalId && value.revision
        ? {
            objective: value.goal,
            goalId: value.goalId,
            revision: value.revision,
            paused: value.paused === true,
          }
        : undefined;
  if (current === undefined) throw Error("无法确认当前目标版本。");
  const runtime = external ? ("external" as const) : ("native" as const);
  return {
    runtime,
    current,
    revision: composerRevision(
      viewerId,
      deviceId,
      sessionId,
      selection.key,
      selection.stamp,
      selection.cwd,
      runtime,
      "runtime" in grant ? grant.runtime : null,
      current,
    ),
  };
}

export async function verifyGoalInput(
  ctx: SessionInputDispatchContext,
  scope: Scope,
  input: NonNullable<import("@cjhyy/code-shell-core").MobileGoalInput>,
  external: boolean,
) {
  const { current, revision, runtime } = await readGoalInput(ctx, scope);
  if (
    input.revision !== revision ||
    external !== (runtime === "external") ||
    (input.action === "create"
      ? current !== null
      : !current ||
        current.goalId !== input.expectedGoalId ||
        current.revision !== input.expectedRevision ||
        (input.action === "continue" && current.paused))
  )
    throw Error("目标或会话已改变，请重新查看后选择继续或替换。");
}
