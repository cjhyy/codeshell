import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { translate, type WebTranslateParams, type WebTranslationKey } from "../i18n/translate.js";
import { loadUILanguage, subscribeUILanguage, type UILanguage } from "../lib/uiLanguage.js";

export type NoticeParams = WebTranslateParams | ((language: UILanguage) => WebTranslateParams);
type LocalNotice = { key: WebTranslationKey; params?: NoticeParams };
type NoticeSink = (text: string, inputId?: string, local?: LocalNotice) => void;

function renderNotice(language: UILanguage, { key, params }: LocalNotice): string {
  return translate(language, key, typeof params === "function" ? params(language) : params);
}

/** String-only consumers still receive the current text. The banner retains its source. */
export function notifyLocal(
  notify: NoticeSink,
  key: WebTranslationKey,
  params?: NoticeParams,
  inputId?: string,
): string {
  const local = { key, params };
  const text = renderNotice(loadUILanguage(), local);
  notify(text, inputId, local);
  return text;
}

export function notifyFailure(
  notify: NoticeSink,
  message: string | undefined,
  fallback: WebTranslationKey,
): void {
  if (message) notify(message);
  else notifyLocal(notify, fallback);
}

export function useRemoteNotice() {
  const language = useSyncExternalStore(subscribeUILanguage, loadUILanguage, loadUILanguage);
  // A Host may send the exact same text as a local notice. Never infer origin from text.
  const [value, setNoticeState] = useState<string | (LocalNotice & { inputId?: string })>();
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noticeMounted = useRef(true);
  useEffect(() => {
    noticeMounted.current = true;
    return () => {
      noticeMounted.current = false;
      if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    };
  }, []);
  const clearLocalNotice = useCallback((key: WebTranslationKey, inputId?: string) => {
    setNoticeState((current) =>
      typeof current === "object" && current.key === key && current.inputId === inputId
        ? undefined
        : current,
    );
  }, []);
  const clearUncertain = useCallback(
    (id: string) => clearLocalNotice("mobile.composer.sendUncertain", id),
    [clearLocalNotice],
  );
  const setNotice = useCallback<NoticeSink>((text, inputId, local) => {
    if (!noticeMounted.current) return;
    setNoticeState(local ? { ...local, inputId } : text);
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => {
      if (!noticeMounted.current) return;
      noticeTimer.current = undefined;
      setNoticeState(undefined);
    }, 5000);
  }, []);
  const notice = typeof value === "object" ? renderNotice(language, value) : value;
  return { notice, setNotice, clearLocalNotice, clearUncertain };
}
