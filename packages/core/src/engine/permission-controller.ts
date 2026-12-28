import type { PermissionRule } from "../types.js";
import { SettingsManager } from "../settings/manager.js";
import {
  AutoApprovalBackend,
  HeadlessApprovalBackend,
  InteractiveApprovalBackend,
  modeGrants,
  getInteractiveApprovalBackend,
  type ApprovalBackend,
  type ApprovalRouter,
  type PermissionClassifier,
} from "../tool-system/permission.js";
import { newSessionPermission } from "../permission-mode.js";
import { continuationPermission } from "../profile/permission-ceiling.js";
import type { EngineConfig } from "./types.js";

type PermissionMode = NonNullable<EngineConfig["permissionMode"]>;

export interface ComposePermissionRulesOptions {
  mode: PermissionMode;
  cwd: string;
  presetRules: readonly PermissionRule[];
  settingsScope?: EngineConfig["settingsScope"];
  projectTrusted?: boolean;
  /** Already loaded trusted Host snapshot; read-only consumers disable migrations. */
  settings?: Pick<SettingsManager, "get">;
}

/**
 * Compose the permission rule list for a session: preset rules, the standing
 * memory-scope carve-outs, mode-derived rules, and finally the user's own
 * `settings.permissions.rules` at highest precedence.
 *
 * Extracted from {@link PermissionController.build} so that a non-Engine caller
 * — notably `SessionToolHost`, which exposes tools to an external Agent Runtime
 * — composes rules the SAME way instead of being handed the obligation and
 * silently getting it wrong. That mattered concretely: a user rule denying a
 * tool lives only in settings, so a path that skips this leaves the user's
 * explicit "no" unenforced for the external runtime while the Native Engine
 * honors it.
 */
export function composePermissionRules(options: ComposePermissionRulesOptions): PermissionRule[] {
  const { mode, cwd } = options;
  const rules = [...options.presetRules];
  rules.push({
    tool: "MemorySave",
    argsPattern: { scope: "^dream$" },
    decision: "allow",
    reason: "Dream scope is the LLM's auto-consolidation workspace",
  });
  rules.push({
    tool: "MemoryDelete",
    argsPattern: { scope: "^dream$" },
    decision: "allow",
    reason: "Dream scope is the LLM's auto-consolidation workspace",
  });
  rules.push(...modeGrants(mode));

  try {
    const settings = (
      options.settings ??
      new SettingsManager(cwd, options.settingsScope ?? "project", options.projectTrusted)
    ).get();
    // unshift: the user's own rules outrank every default.
    if (settings.permissions?.rules?.length) rules.unshift(...settings.permissions.rules);
  } catch {
    // An unexpected read failure may hide a denial. Never let a preset grant replace it.
    rules.unshift({
      tool: "*",
      decision: "ask",
      unreadable: "guards",
      reason: "The permission settings could not be read. Check the settings files before approving.",
    });
  }
  return rules;
}

export class PermissionController {
  private mode: PermissionMode;
  private inPlanMode: boolean;
  private pendingMode: PermissionMode | null = null;
  private pendingPlanMode: boolean | null = null;
  /** The permission plan mode was entered from; leaving it never allows more. */
  private beforePlan: PermissionMode = newSessionPermission;
  /** The last run was in plan mode only because the Session's run before it was. */
  private carriedPlan = false;
  private activePermission: PermissionClassifier | undefined;
  private activeApprovalRouter: ApprovalRouter | undefined;
  private readonly interactiveBackends = new WeakMap<ApprovalRouter, InteractiveApprovalBackend>();

  constructor(
    private readonly deps: {
      config: () => EngineConfig;
      updateConfig: (next: EngineConfig) => void;
      presetRules: () => PermissionRule[];
      runInProgress: () => boolean;
    },
  ) {
    this.mode = deps.config().permissionMode ?? newSessionPermission;
    this.inPlanMode = this.mode === "plan";
  }

  get permissionMode(): PermissionMode {
    return this.mode;
  }

  get planMode(): boolean {
    return this.inPlanMode || this.carriedPlan;
  }

  /** Called as each run starts, so a plan mode that nobody named again can still be left. */
  startRun(carriedPlan: boolean): void {
    this.carriedPlan = carriedPlan;
    // What it was entered from is not recorded.
    if (carriedPlan) this.beforePlan = "default";
  }

  attach(permission: PermissionClassifier, approvalRouter?: ApprovalRouter): void {
    this.activePermission = permission;
    this.activeApprovalRouter = approvalRouter;
  }

  detach(permission: PermissionClassifier): void {
    if (this.activePermission !== permission) return;
    this.activePermission = undefined;
    this.activeApprovalRouter = undefined;
    permission.setApprovalStateListener(undefined);
    permission.setApprovalEventListener(undefined);
  }

  build(
    mode: PermissionMode,
    cwd: string,
    approvalRouter?: ApprovalRouter,
  ): { rules: PermissionRule[]; backend: ApprovalBackend } {
    const config = this.deps.config();
    const rules = composePermissionRules({
      mode,
      cwd,
      presetRules: this.deps.presetRules(),
      settingsScope: config.settingsScope,
      projectTrusted: config.projectTrusted,
    });

    if (config.approvalBackend) {
      return {
        rules,
        backend:
          mode === "auto"
            ? new AutoApprovalBackend(config.approvalBackend)
            : config.approvalBackend,
      };
    }
    if (mode === "auto") return { rules, backend: new AutoApprovalBackend() };

    let interactive: InteractiveApprovalBackend;
    if (approvalRouter) {
      interactive =
        this.interactiveBackends.get(approvalRouter) ??
        new InteractiveApprovalBackend(approvalRouter);
      this.interactiveBackends.set(approvalRouter, interactive);
    } else {
      interactive = getInteractiveApprovalBackend();
    }
    const backend = interactive.hasPromptFn()
      ? interactive
      : new HeadlessApprovalBackend(mode === "bypassPermissions" ? "approve-all" : "deny-all");
    return { rules, backend };
  }

  /** The mode asked for last; a change made during a run applies after it. */
  private get requestedMode(): PermissionMode {
    return this.pendingMode ?? (this.carriedPlan ? "plan" : this.mode);
  }

  setPermissionMode(mode: PermissionMode): void {
    // A run asking for plan mode may have a permission of its own.
    if (mode === "plan" && this.requestedMode !== "plan")
      this.beforePlan = this.pendingMode ?? this.activePermission?.getMode() ?? this.mode;
    if (this.deps.runInProgress()) {
      this.pendingMode = mode;
      this.pendingPlanMode = mode === "plan";
      return;
    }
    this.apply(mode, mode === "plan");
  }

  applyPending(): void {
    if (this.pendingMode === null) return;
    const mode = this.pendingMode;
    const planMode = this.pendingPlanMode ?? mode === "plan";
    this.pendingMode = null;
    this.pendingPlanMode = null;
    this.apply(mode, planMode);
  }

  getPermissionMode(when?: "next"): PermissionMode {
    if (when === "next" && this.pendingMode !== null) return this.pendingMode;
    return this.deps.config().permissionMode ?? newSessionPermission;
  }

  getPermissionRules(mode = this.getPermissionMode()): PermissionRule[] {
    const config = this.deps.config();
    return this.build(mode, config.cwd ?? process.cwd(), this.activeApprovalRouter).rules;
  }

  setPlanMode(value: boolean): void {
    if (value) {
      this.setPermissionMode("plan");
    } else if (this.requestedMode === "plan") {
      const before = continuationPermission(this.beforePlan, newSessionPermission);
      this.setPermissionMode(before === "plan" ? "default" : before);
    }
  }

  private apply(mode: PermissionMode, planMode: boolean): void {
    const config = { ...this.deps.config(), permissionMode: mode };
    this.deps.updateConfig(config);
    this.mode = mode;
    this.inPlanMode = planMode;
    this.carriedPlan = false;
    if (!this.activePermission) return;
    const { rules, backend } = this.build(
      mode,
      config.cwd ?? process.cwd(),
      this.activeApprovalRouter,
    );
    this.activePermission.reconfigure(mode, backend, rules);
  }
}
