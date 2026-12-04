import { randomUUID } from "node:crypto";
import {
  AccountPreferencesController,
  type AccountContextSubject,
  type AccountPreferencesAPI,
} from "@cjhyy/code-shell-web/account";
import {
  nativeContextInput,
  type NativeContextRequest,
  type NativeContextResult,
} from "@cjhyy/code-shell-server/account";
import type {
  DesktopPreferenceAction,
  DesktopPreferenceView,
} from "../shared/account-preferences.js";

type Authority = { subject: AccountContextSubject; root: string; generation: number };
type Backend = {
  preferenceAuthority(): Authority | undefined;
  context(
    input: NativeContextRequest,
    authorized?: () => boolean,
    signal?: AbortSignal,
  ): Promise<NativeContextResult>;
};
function same(a?: Authority, b?: Authority) {
  return (
    !!a &&
    !!b &&
    a.root === b.root &&
    a.generation === b.generation &&
    a.subject.accountOrigin === b.subject.accountOrigin &&
    a.subject.accountId === b.subject.accountId
  );
}

export class DesktopAccountPreferences {
  private controller: AccountPreferencesController;
  private active?: Authority;
  private activated?: Authority;
  private binding?: string;
  private sequence = 0;
  constructor(
    private backend: Backend,
    private readonly canSync: () => boolean,
    changed: (view: DesktopPreferenceView) => void,
  ) {
    const transport: AccountPreferencesAPI = {
      readContext: async (subject, signal) => {
        const active = this.active;
        if (!active) throw Error("账号会话已改变。");
        const reply = await backend.context(
          { op: "read", subject },
          () => this.active === active,
          signal,
        );
        if (reply.op !== "read" || reply.root !== active.root) throw Error("账号会话已改变。");
        return reply;
      },
      patchPreferences: async (subject, root, revision, mutationId, patch, signal) => {
        const active = this.active;
        if (!active) throw Error("账号会话已改变。");
        const reply = await backend.context(
          { op: "patch", subject, root, revision, mutationId, patch },
          () => this.active === active && this.canSync(),
          signal,
        );
        if (reply.op !== "patch" || reply.root !== root) throw Error("账号会话已改变。");
        return reply;
      },
    };
    this.controller = new AccountPreferencesController(transport, () => {}, randomUUID);
    this.controller.subscribe(() => {
      ++this.sequence;
      changed(this.snapshot());
    });
  }
  snapshot(): DesktopPreferenceView {
    return { ...this.controller.snapshot(), sequence: this.sequence, binding: this.binding };
  }
  display() {
    const state = this.controller.snapshot().module;
    return { sequence: this.sequence, ...(state?.status === "ready" ? state.data : {}) };
  }
  clear() {
    if (!this.active) return;
    this.active = undefined;
    this.binding = undefined;
    this.controller.bind();
  }
  reconcile() {
    const observed = this.backend.preferenceAuthority();
    if (this.activated && !same(this.activated, observed)) this.activated = undefined;
    if (this.active && !same(this.active, observed)) this.clear();
  }
  availability(state: string) {
    this.reconcile();
    if (state === "hidden") {
      this.clear();
      return;
    }
    if (state === "ready" && this.activated && !this.active) this.bind(this.activated);
  }
  private bind(authority: Authority) {
    this.active = authority;
    this.binding = randomUUID();
    this.controller.bind(authority.subject, authority.root);
  }
  /** Acquisition begins only after the explicit account login or restoration path. */
  activate(identity: { origin: string; accountId: string }) {
    this.reconcile();
    const next = this.backend.preferenceAuthority();
    if (
      !next ||
      next.subject.accountOrigin !== identity.origin ||
      next.subject.accountId !== identity.accountId
    )
      return;
    this.activated = next;
    if (!this.canSync()) return;
    if (same(this.active, next)) void this.controller.refresh();
    else this.bind(next);
  }
  async request(action: DesktopPreferenceAction): Promise<DesktopPreferenceView> {
    this.reconcile();
    if (!action || typeof action !== "object") throw Error("账号偏好请求无效。");
    if (action.op === "snapshot") return this.snapshot();
    if (!this.active || this.binding !== action.binding || !this.canSync())
      throw Error("当前账号无法同步偏好。");
    if (action.op === "refresh") await this.controller.refresh();
    else if (action.op === "keep") {
      if (action.revision !== this.controller.snapshot().module?.revision)
        throw Error("另一窗口已更新账号偏好，请核对当前值。");
      this.controller.keepRemote();
    } else if (action.op === "save") {
      const state = this.controller.snapshot();
      if (state.saving || state.uncertain) throw Error("另一项偏好变更仍在确认。");
      if (action.revision !== state.module?.revision)
        throw Error("另一窗口已更新账号偏好，请核对当前值后再保存。");
      const validated = nativeContextInput({
        op: "patch",
        subject: this.active.subject,
        root: this.active.root,
        revision: action.revision,
        mutationId: randomUUID(),
        patch: action.patch,
      });
      if (validated.op !== "patch") throw Error("账号偏好请求无效。");
      await this.controller.save(validated.patch);
    } else throw Error("账号偏好请求无效。");
    return this.snapshot();
  }
}
