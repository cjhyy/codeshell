import { useEffect, useRef, useState, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerServiceWorker } from "../../../web/app/register-service-worker.js";
import { HubPanels } from "../../../web/app/HubPanels.js";
import { PanelHost } from "../../../web/app/PanelHost.js";
import { api } from "../../../web/app/auth.js";
import type { ComponentProps } from "react";
import type { ManagedPanel, PanelSnapshot } from "@cjhyy/code-shell-web/panels";
import { setApiWorkspace } from "../../../web/app/api-context.js";
import { PhonePanels, readPhonePanelEntry } from "../../../web/app/PhonePanels.js";
import { DesktopApp } from "../../../web/app/DesktopApp.js";

import { LinkCallbackPage } from "../../../web/app/LinkCallback.js";
import { readBrowserLinkCallback } from "../../../web/app/remote-link-authorization.js";
import { initThemePreference } from "../../../web/app/theme.js";
import { initWebsiteLanguage } from "../../../web/app/website-language.js";

// The Web workbench appearance toggle (system / light / dark) applies here too.
initThemePreference();
initWebsiteLanguage();

const callback = readBrowserLinkCallback();
const phonePanels = callback ? null : readPhonePanelEntry();
const element = document.getElementById("app");
if (!element) throw new Error("#app mount node missing");

// The native host has already established the paired HTTP session.
const query = new URLSearchParams(location.search);
const nativePanels = query.get("nativePanels") === "1";
if (nativePanels) {
  // Paired Desktop scopes its HTTP API by the validated workspace path.
  setApiWorkspace(query.get("cwd") || undefined);
}

function NativePanelPage() {
  const [panel, open] = useState<ManagedPanel>();
  const panelId = query.get("panel");
  const sessionId = panelId ? query.get("session") || undefined : undefined;
  const [error, fail] = useState("");
  const sequence = useRef(0);
  useEffect(() => {
    if (!panelId) return;
    const abort = new AbortController();
    void api<PanelSnapshot>("/api/v1/panels", { signal: abort.signal })
      .then((value) => {
        const item = value.panels.find((p) => p.id === panelId);
        if (!item?.enabled || !item.compatibility.supported)
          throw Error("面板已停用或绑定已变化，请返回面板列表。");
        if (!abort.signal.aborted) open(item);
      })
      .catch((e) => {
        if (!abort.signal.aborted) fail(e.message);
      });
    return () => abort.abort();
  }, [panelId]);
  async function submit(
    request: Parameters<ComponentProps<typeof PanelHost>["onSubmitPrompt"]>[0],
  ): Promise<{ accepted: true }> {
    const bridge = (
      window as Window & { ReactNativeWebView?: { postMessage: (data: string) => void } }
    ).ReactNativeWebView;
    if (
      !sessionId ||
      request.sessionId !== sessionId ||
      request.modelTraceSource !== "panel:" + panelId ||
      !bridge
    )
      throw Error("请从当前会话的 Dot 打开此面板。");
    const id = ++sequence.current,
      nonce = location.hash.slice(1);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: string) => {
        window.removeEventListener("codeshell-panel-result", receive);
        clearTimeout(timer);
        if (error) reject(Error(error));
        else resolve();
      };
      const receive = (event: Event) => {
        const result = (event as CustomEvent).detail;
        if (result?.id === id && result.nonce === nonce) finish(result.error);
      };
      const timer = setTimeout(() => finish("未确认送达，请先在会话中查看结果。"), 60000);
      window.addEventListener("codeshell-panel-result", receive);
      try {
        bridge.postMessage(JSON.stringify({ ...request, id, nonce, kind: "panel.submit" }));
      } catch {
        finish("手机连接已断开。");
      }
    });
    return { accepted: true };
  }
  const close = () => {
    const host = (
      window as Window & { ReactNativeWebView?: { postMessage: (data: string) => void } }
    ).ReactNativeWebView;
    if (panelId && host) {
      host.postMessage("panel.close:" + location.hash.slice(1));
      return;
    }
    open(undefined);
  };
  const [expired, setExpired] = useState(false);
  const onAuthLost = () => setExpired(true);
  if (expired) return <p role="alert">连接已失效，请关闭面板后重新连接电脑。</p>;
  if (error) return <p role="alert">{error}</p>;
  if (panelId && !panel) return <p role="status">正在打开面板…</p>;
  return (
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        minWidth: 0,
        overflow: "auto",
        height: "100dvh",
      }}
    >
      {panel ? (
        <PanelHost
          panel={panel}
          busy={false}
          onAuthLost={onAuthLost}
          sessionId={sessionId}
          onClose={close}
          onSubmitPrompt={submit}
        />
      ) : (
        <HubPanels host="desktop" onAuthLost={onAuthLost} onOpen={open} />
      )}
    </main>
  );
}

createRoot(element).render(
  <StrictMode>
    {callback ? (
      <LinkCallbackPage callback={callback} />
    ) : nativePanels ? (
      <NativePanelPage />
    ) : phonePanels ? (
      <PhonePanels {...phonePanels} />
    ) : (
      <DesktopApp />
    )}
  </StrictMode>,
);

if (!phonePanels) registerServiceWorker("/mobile/");
