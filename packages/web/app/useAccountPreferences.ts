import React from "react";
import { browserId } from "./auth.js";
import {
  mergePreferencePatch,
  type AccountContextSubject,
  type AccountPreferences,
  type PreferenceModule,
  type PreferencePatch,
} from "../src/account/context.js";
import type { AccountWebClient } from "./account-api.js";
import { setAccountUILanguage } from "../src/lib/uiLanguage.js";
import { setAccountTheme } from "./theme.js";

type API = Pick<AccountWebClient, "readContext" | "patchPreferences">;
type View = {
  module?: PreferenceModule;
  loading: boolean;
  saving: boolean;
  error?: string;
  conflict?: PreferencePatch;
  uncertain?: PreferencePatch;
};
const empty: View = { loading: false, saving: false };
const values = (module: PreferenceModule): AccountPreferences =>
  module.status === "ready" ? module.data : {};
type Binding = {
  subject: AccountContextSubject;
  root: string;
  abort: AbortController;
  sequence: number;
  read?: Promise<void>;
};

/** One instance per mounted account authority. All asynchronous completions belong to a binding. */
export class AccountPreferencesController {
  private binding?: Binding;
  private view: View = empty;
  private listeners = new Set<() => void>();
  constructor(
    private api: API,
    private apply: (
      theme: AccountPreferences["themeMode"],
      language: AccountPreferences["uiLanguage"],
    ) => void,
  ) {}
  snapshot = () => this.view;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  private display(view: View) {
    this.view = view;
    const data = view.module?.status === "ready" ? view.module.data : undefined;
    this.apply(data?.themeMode, data?.uiLanguage);
    for (const notify of this.listeners) notify();
  }
  bind(subject?: AccountContextSubject, root?: string) {
    this.binding?.abort.abort();
    this.binding =
      subject && root ? { subject, root, abort: new AbortController(), sequence: 0 } : undefined;
    this.display(empty);
    if (this.binding) void this.refresh();
  }
  refresh = (): Promise<void> => {
    const bound = this.binding;
    if (!bound || this.view.saving) return Promise.resolve();
    if (bound.read) return bound.read;
    const sequence = ++bound.sequence;
    this.display({ ...this.view, loading: true, error: undefined });
    const read = this.api
      .readContext(bound.subject, bound.abort.signal)
      .then((result) => {
        if (this.binding !== bound || sequence !== bound.sequence) return;
        const pending = this.view.uncertain;
        const confirmed = result.preferences && result.preferences.status !== "unavailable";
        const differs =
          pending &&
          confirmed &&
          Object.entries(pending).some(
            ([key, value]) =>
              values(result.preferences!)[key as keyof AccountPreferences] !== (value ?? undefined),
          );
        this.display({
          ...this.view,
          loading: false,
          module: result.preferences,
          ...(pending &&
            confirmed && { uncertain: undefined, conflict: differs ? pending : undefined }),
          ...(!result.preferences && { error: "此服务未提供可识别的账号偏好。" }),
        });
      })
      .catch((error) => {
        if (this.binding === bound && sequence === bound.sequence)
          this.display({
            ...this.view,
            loading: false,
            error: error instanceof Error ? error.message : "无法读取账号偏好。",
          });
      })
      .finally(() => {
        if (bound.read === read) bound.read = undefined;
      });
    bound.read = read;
    return read;
  };
  keepRemote = () => this.display({ ...this.view, conflict: undefined, error: undefined });
  save = async (patch: PreferencePatch): Promise<void> => {
    const bound = this.binding,
      base = this.view.module;
    if (!bound || !base || base.status === "unavailable" || this.view.saving || this.view.uncertain)
      return;
    ++bound.sequence;
    bound.read = undefined;
    this.display({ module: base, saving: true, loading: false });
    try {
      const write = (revision: string, change: PreferencePatch) =>
        this.api.patchPreferences(
          bound.subject,
          bound.root,
          revision,
          browserId(),
          change,
          bound.abort.signal,
        );
      let reply = await write(base.revision, patch);
      if (this.binding !== bound) return;
      if (reply.conflict) {
        const merged = mergePreferencePatch(values(base), values(reply.module), patch);
        if (merged && Object.keys(merged).length) {
          reply = await write(reply.module.revision, merged);
          if (this.binding !== bound) return;
        } else if (merged) {
          this.display({ ...empty, module: reply.module });
          return;
        }
      }
      this.display({ ...empty, module: reply.module, ...(reply.conflict && { conflict: patch }) });
      if (!reply.conflict) await this.refresh();
    } catch (error) {
      if (this.binding !== bound) return;
      this.display({ ...empty, module: this.view.module, uncertain: patch });
      // A lost acknowledgement may follow a successful commit. Reconcile by reading;
      // only an explicit user choice can submit a different write after that.
      await this.refresh();
      if (this.binding !== bound) return;
      if (this.view.uncertain || this.view.conflict)
        this.display({
          ...this.view,
          error:
            this.view.error ??
            (error instanceof Error ? error.message : "未能确认账号偏好的保存结果。"),
        });
    }
  };
}

export function useAccountPreferences(
  api: AccountWebClient,
  origin: string,
  accountId?: string,
  root?: string,
) {
  const controller = React.useMemo(
    () =>
      new AccountPreferencesController(api, (theme, language) => {
        setAccountTheme(theme);
        setAccountUILanguage(language);
      }),
    [api],
  );
  React.useLayoutEffect(() => {
    controller.bind(accountId ? { accountId, accountOrigin: origin } : undefined, root);
    if (accountId && root) window.addEventListener("focus", controller.refresh);
    return () => {
      window.removeEventListener("focus", controller.refresh);
      controller.bind();
    };
  }, [controller, origin, accountId, root]);
  const view = React.useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  return {
    available: Boolean(accountId && root),
    ...view,
    refresh: controller.refresh,
    save: controller.save,
    keepRemote: controller.keepRemote,
  };
}
