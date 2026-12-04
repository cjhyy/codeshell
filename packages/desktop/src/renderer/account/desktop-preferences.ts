import React from "react";
import type {
  DesktopPreferenceAction,
  DesktopPreferenceApi,
  DesktopPreferenceView,
} from "../../shared/account-preferences.js";
import { setDesktopAccountTheme } from "../theme.js";
import { setAccountUILanguage } from "../uiLanguage.js";

const empty: DesktopPreferenceView = { sequence: -1, loading: false, saving: false };
let view = empty;
const listeners = new Set<() => void>();
let api: DesktopPreferenceApi | undefined;
function receive(next: DesktopPreferenceView) {
  if (next.sequence <= view.sequence) return;
  view = next;
  const data = next.module?.status === "ready" ? next.module.data : undefined;
  setDesktopAccountTheme(data?.themeMode);
  setAccountUILanguage(data?.uiLanguage);
  for (const notify of listeners) notify();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
export function useDesktopPreferenceView() {
  return React.useSyncExternalStore(
    subscribe,
    () => view,
    () => empty,
  );
}
export async function desktopPreferenceRequest(action: DesktopPreferenceAction) {
  const owner = api;
  if (!owner) throw Error("此窗口无法读取账号偏好。");
  const reply = await owner.request(action);
  if (owner === api) receive(reply);
}
export function startDesktopPreferences(owner?: DesktopPreferenceApi) {
  if (!owner) return;
  api = owner;
  const stop = owner.onChanged(receive);
  void desktopPreferenceRequest({ op: "snapshot" }).catch(() => {});
  const focus = () => {
    if (view.binding)
      void desktopPreferenceRequest({ op: "refresh", binding: view.binding }).catch(() => {});
  };
  window.addEventListener("focus", focus);
  const dispose = () => {
    window.removeEventListener("focus", focus);
    stop();
    if (api !== owner) return;
    api = undefined;
    view = empty;
    setDesktopAccountTheme(undefined);
    setAccountUILanguage(undefined);
    for (const notify of listeners) notify();
  };
  window.addEventListener("pagehide", dispose, { once: true });
  return dispose;
}

/** Popouts receive only effective account display settings and have no account write access. */
export function startPopoutPreferences(owner?: DesktopPreferenceApi) {
  if (!owner) return;
  let sequence = -1,
    live = true;
  const apply = (next: Awaited<ReturnType<DesktopPreferenceApi["display"]>>) => {
    if (!live || next.sequence <= sequence) return;
    sequence = next.sequence;
    setDesktopAccountTheme(next.themeMode);
    setAccountUILanguage(next.uiLanguage);
  };
  const stop = owner.onDisplayChanged(apply);
  void owner
    .display()
    .then(apply)
    .catch(() => {});
  window.addEventListener(
    "pagehide",
    () => {
      live = false;
      stop();
    },
    { once: true },
  );
}
