import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { SessionState, WorkspaceProfile } from "@cjhyy/code-shell-core/extension/host";
import {
  isPetExecutionTarget,
  validPetExecutionBinding,
  type PetExecutionOption,
  type PetExecutionTarget,
  type PetExecutionBinding,
} from "../index.js";
import {
  isRuntimeModelPresentationCurrent,
  normalizeExternalRuntimeModelKey,
  parseExternalRuntimeModelKey,
  persistedWorkbenchModelKey,
  type ExternalRuntimeModelEntry,
  executionRuntimeId,
  resolveExecutionSelection,
  isSessionModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import type { PetDelegatedEnginePermissionMode } from "../browser/pet-settings.js";
import { mapWithConcurrency } from "./map-with-concurrency.js";
import type { PetAutoDelegation } from "./pet-dispatch-service.js";

type Choice = NonNullable<SessionState["profileChoice"]>;
type Profile = Pick<WorkspaceProfile, "name" | "runtime" | "permissionCeiling">;
type Workspace = { mainRoot: string; cwd: string; assertStartAuthority(): void };
type TargetState = Pick<
  SessionState,
  | "sessionId"
  | "cwd"
  | "workspace"
  | "kind"
  | "origin"
  | "archivedAt"
  | "model"
  | "provider"
  | "modelConnectionId"
  | "startedAt"
  | "profileChoice"
  | "workspaceProfile"
>;
type Catalog = {
  profiles: readonly Profile[];
  inherited?: string;
  // Older delegated-work sources may supply extra restrictions. They can
  // only narrow the binding and are never exposed as composer capabilities.
  external: readonly (ExternalRuntimeModelEntry & {
    permissionModes?: readonly ("plan" | "default")[];
    supportsGoal?: boolean;
  })[];
  native: readonly string[];
  fallback: string | null;
  mode: PetDelegatedEnginePermissionMode;
};

/** The external runtimes' own rules for a digital human and what it may do. */
export interface MimiProfileRules {
  /** Throws for a value that is no profile choice. */
  parseChoice(value: unknown): Choice | undefined;
  persistedChoice(
    state: Pick<TargetState, "profileChoice" | "workspaceProfile">,
  ): Choice | undefined;
  choiceKey(choice: Choice): string;
  /** Throws when `mode` is wider than `ceiling`. */
  assertPermissionCeiling(
    mode: PetDelegatedEnginePermissionMode | "dontAsk",
    ceiling: Profile["permissionCeiling"],
  ): void;
}

export interface MimiDirectorySource {
  profileRules: MimiProfileRules;
  projects(): Promise<readonly { path: string }[]>;
  noWorkspaceCwd: string;
  state(sessionId: string): TargetState | undefined;
  workspace(sessionId: string, project: string): Promise<Workspace>;
  catalog(mainRoot: string, cwd: string): Promise<Catalog>;
  native(
    cwd: string,
    key: string,
    choice: Choice,
  ): {
    model: string;
    provider: string;
    supportsVision?: boolean;
    fingerprint: string;
  };
}

class Unavailable extends Error {
  constructor(
    readonly reason: NonNullable<PetExecutionOption["unavailable"]>,
    message: string,
  ) {
    super(message);
  }
}

function keys(catalog: Catalog) {
  return [
    ...catalog.native.filter(
      (key) =>
        isSessionModelKey(key) &&
        !parseExternalRuntimeModelKey(key) &&
        !key.startsWith("external-runtime/"),
    ),
    ...catalog.external
      .filter((row) => {
        if (!isSessionModelKey(row.key) || !isRuntimeModelPresentationCurrent(row)) return false;
        const parsed = parseExternalRuntimeModelKey(row.key);
        return (
          parsed &&
          parsed.kind === row.kind &&
          parsed.runtimeId === row.runtimeId &&
          row.provider === (parsed.runtimeId ?? parsed.kind) &&
          parsed.runtimeId !== "native" &&
          normalizeExternalRuntimeModelKey(row.key) === row.key
        );
      })
      .map((row) => row.key),
  ];
}

function selection(
  rules: MimiProfileRules,
  catalog: Catalog,
  target: PetExecutionTarget,
  state?: TargetState,
  availableKeys = keys(catalog),
) {
  const choice: Choice = state
    ? (rules.parseChoice(rules.persistedChoice(state)) ?? { kind: "inherit" })
    : target.kind === "profile"
      ? target
      : { kind: "none" };
  if (target.kind === "profile" && (choice.kind !== "profile" || target.name !== choice.name))
    throw Error("原会话的数字人绑定不符，未改绑。");
  const name =
    choice.kind === "profile"
      ? choice.name
      : choice.kind === "inherit"
        ? catalog.inherited
        : undefined;
  const profiles = catalog.profiles.filter((p) => p.name === name);
  if (name && profiles.length !== 1) throw new Unavailable("model", "指定数字人已删除或不可用。");
  const profile = profiles[0];
  const explicit = state && persistedWorkbenchModelKey(state);
  if (state && !explicit) throw Error("原会话模型无法核验，未切换模型。");
  const fallback = catalog.fallback && normalizeExternalRuntimeModelKey(catalog.fallback);
  // Direct use takes the workspace default on that runtime, otherwise the
  // directory's preferred (first) entry. Profile preferences use the shared
  // strict resolver, including its rejection of ambiguous preferences.
  const direct =
    !state && target.kind === "runtime"
      ? fallback && executionRuntimeId(fallback) === target.id
        ? fallback
        : availableKeys.find((key) => executionRuntimeId(key) === target.id)
      : undefined;
  let selected: ReturnType<typeof resolveExecutionSelection>;
  try {
    selected = resolveExecutionSelection({
      explicit: explicit || direct,
      profileRuntime: profile?.runtime,
      fallback: target.kind === "profile" ? fallback : null,
      availableKeys,
    });
  } catch {
    throw new Unavailable("model", "执行模型缺失或不唯一，请核对模型目录和数字人设置。");
  }
  const { modelKey } = selected;
  const runtimeId = executionRuntimeId(modelKey);
  if (
    (target.kind === "runtime" && runtimeId !== target.id) ||
    availableKeys.filter((k) => k === modelKey).length !== 1
  )
    throw new Unavailable("model", "指定运行时或原会话模型不可用，未切换执行目标。");
  const parsed = parseExternalRuntimeModelKey(modelKey);
  const rows = parsed ? catalog.external.filter((r) => r.key === modelKey) : [];
  if (rows.length > 1) throw new Unavailable("model", "执行目录中存在重复的模型。");
  const row = rows[0];
  if (parsed && (!row || parsed.runtimeId || !parsed.model))
    throw new Unavailable("unsupported", "当前派活提交接口不支持该描述运行时。");
  if (selected.effort)
    throw new Unavailable("unsupported", "当前派活接口不能保证数字人的推理强度设置。");
  if (state && parsed && (state.provider !== parsed.kind || state.modelConnectionId))
    throw Error("原会话的运行时与模型冲突。");
  const permissionMode = parsed && catalog.mode === "auto" ? "dontAsk" : catalog.mode;
  try {
    rules.assertPermissionCeiling(permissionMode, profile?.permissionCeiling);
    if (row?.permissionModes && !row.permissionModes.some((mode) => mode === permissionMode))
      throw Error();
  } catch {
    throw new Unavailable("permissions", "当前委派权限超出数字人上限或运行时能力。");
  }
  return { choice, name, runtimeId, modelKey, row, permissionMode } as const;
}

export class PetExecutionDirectory {
  constructor(private readonly source: MimiDirectorySource) {}

  hasSession(sessionId: string): boolean {
    return this.source.state(sessionId) !== undefined;
  }

  /** Paths come only from the registered project list. Never publish settings or model keys. */
  async options() {
    const projects = (await this.source.projects()).slice(0, 63);
    return mapWithConcurrency([null, ...projects.map((p) => p.path)], 4, async (workspacePath) => {
      const cwd = workspacePath ?? this.source.noWorkspaceCwd;
      const targets: PetExecutionOption[] = [];
      try {
        const catalog = await this.source.catalog(cwd, cwd);
        const availableKeys = keys(catalog);
        const candidates: PetExecutionTarget[] = [
          ...Array.from(new Set(availableKeys.map(executionRuntimeId)), (id) => ({
            kind: "runtime" as const,
            id,
          })),
          ...Array.from(new Set(catalog.profiles.map((p) => p.name)), (name) => ({
            kind: "profile" as const,
            name,
          })),
        ];
        for (const target of candidates.filter(isPetExecutionTarget).slice(0, 128)) {
          try {
            selection(this.source.profileRules, catalog, target, undefined, availableKeys);
            targets.push(target);
          } catch (error) {
            targets.push({
              ...target,
              unavailable: error instanceof Unavailable ? error.reason : "model",
            });
          }
        }
      } catch {
        // A failed directory read grants no targets; ordinary work remains available.
      }
      return { workspacePath, targets };
    });
  }

  async resolve(input: PetAutoDelegation, sessionId: string) {
    const target = input.executionTarget;
    if (!isPetExecutionTarget(target) || input.executionBackend !== undefined)
      throw Error("无效的派活目标。");
    const project = input.workspacePath ?? this.source.noWorkspaceCwd;
    if (
      !isAbsolute(project) ||
      (input.workspacePath !== null &&
        !(await this.source.projects().catch(() => [])).some((p) => p.path === project))
    )
      throw Error("工作区已移除或未获授权。");
    const original = this.source.state(sessionId);
    const workspace = await this.source.workspace(sessionId, project).catch(() => {
      throw Error("无法验证原工作目录或项目授权。");
    });
    const { cwd, mainRoot } = workspace;
    if (!isAbsolute(cwd) || !isAbsolute(mainRoot)) throw Error("工作目录无效。");
    const catalog = await this.source.catalog(mainRoot, cwd).catch((error: unknown) => {
      // The person has to repair a damaged settings file, so say which one it is. The Host
      // passes Core's DamagedFileError on as text, and neither quotes the file.
      const damaged = String(error).split("DamagedFileError: ")[1];
      throw Error(`当前项目的模型目录或权限不可用${damaged ? `：${damaged}` : "。"}`);
    });
    try {
      workspace.assertStartAuthority();
    } catch {
      throw Error("工作目录授权已失效。");
    }
    const state = this.source.state(sessionId);
    if (
      state?.startedAt !== original?.startedAt ||
      Boolean(input.targetSessionId) !== !!state ||
      (input.targetSessionId !== undefined && input.targetSessionId !== sessionId) ||
      (state &&
        (!Number.isSafeInteger(state.startedAt) ||
          state.startedAt <= 0 ||
          state.sessionId !== sessionId ||
          state.origin !== "desktop" ||
          (state.kind !== undefined && state.kind !== "work") ||
          state.archivedAt !== undefined ||
          state.cwd !== mainRoot ||
          (state.workspace?.root ?? state.cwd) !== cwd))
    )
      throw Error("原工作会话身份或工作目录不符，未新建或改绑。");
    const { choice, name, runtimeId, modelKey, row, permissionMode } = selection(
      this.source.profileRules,
      catalog,
      target,
      state,
    );
    let native: ReturnType<MimiDirectorySource["native"]> | undefined;
    if (!row) {
      try {
        native = this.source.native(mainRoot, modelKey, choice);
      } catch {
        throw Error("原生模型连接不可用。");
      }
      if (state && (state.model !== native.model || state.provider !== native.provider))
        throw Error("原生会话的实际模型已改变。");
    }
    if (input.inputAttachments?.attachments.length && !(row ?? native)?.supportsVision)
      throw Error("所选模型未确认支持图片，未派发。");
    if ((input.goalObjective || input.goalContinuation) && row?.supportsGoal === false)
      throw Error("所选模型不支持 Goal。");
    const binding: PetExecutionBinding = {
      runtimeId,
      modelKey,
      choice: this.source.profileRules.choiceKey(choice),
      ...(state && { sessionStartedAt: state.startedAt }),
      basis: createHash("sha256")
        .update(
          JSON.stringify([
            sessionId,
            mainRoot,
            cwd,
            name,
            permissionMode,
            native?.provider,
            native?.model,
          ]),
        )
        .digest("hex"),
    };
    const previous = input.executionBinding;
    if (
      previous !== undefined &&
      (!validPetExecutionBinding(target, previous) ||
        (previous.sessionStartedAt !== undefined &&
          previous.sessionStartedAt !== binding.sessionStartedAt) ||
        previous.basis !== binding.basis ||
        previous.choice !== binding.choice ||
        previous.modelKey !== binding.modelKey ||
        previous.runtimeId !== runtimeId)
    )
      throw Error("原工作会话的模型、权限或身份已改变，未切换目标。");
    return {
      binding,
      cwd,
      choice,
      permissionMode,
      configuredModel: native && { id: modelKey, expectedFingerprint: native.fingerprint },
    };
  }
}
