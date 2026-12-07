import { useEffect, useState } from "react";
import type { ManagedPanel, PanelSnapshot } from "../src/panels.js";
import { ApiError, api, post } from "./auth.js";
import { setApiWorkspace } from "./api-context.js";
import { PanelHost } from "./PanelHost.js";
import "./phone-panels.css";

const ROOT = "/api/v1/panels";
const labels = {
  zh: {
    title: "面板",
    loading: "正在读取面板…",
    noPanels: "当前工作区没有可在手机打开的面板。",
    expired: "面板入口已失效，请回到 App 重新打开。",
    failed: "暂时无法读取面板，请回到 App 重试。",
    draft: "请关闭手机面板，在对话中发送提示词。",
  },
  en: {
    title: "Panels",
    loading: "Loading panels…",
    noPanels: "No panels in this workspace are available on the phone.",
    expired: "The Panel entry expired. Reopen it from the app.",
    failed: "Could not load panels. Try again from the app.",
    draft: "Close Panels and send the prompt in the conversation.",
  },
};

type Language = keyof typeof labels;

interface PhonePanelEntry {
  language: Language;
  snapshot: Promise<PanelSnapshot>;
}

export function readPhonePanelEntry(): PhonePanelEntry | null {
  const url = new URL(window.location.href);
  const language = url.searchParams.get("phonePanels");
  if (language !== "zh" && language !== "en") return null;
  const ticket = new URLSearchParams(url.hash.slice(1)).get("ticket");
  if (url.hash) {
    url.hash = "";
    window.history.replaceState(window.history.state, "", url.href);
  }
  // The entry is one-use. Create one promise before React mounts; StrictMode
  // may subscribe to this same in-flight request more than once.
  return { language, snapshot: enterPanelWorkspace(ticket) };
}

async function enterPanelWorkspace(ticket: string | null): Promise<PanelSnapshot> {
  if (ticket) {
    const { workspace } = await post<{ workspace: string }>("/api/v1/desktop/panel-entry/consume", {
      ticket,
    });
    if (typeof workspace !== "string" || !workspace) throw new Error("Invalid Panel workspace");
    setApiWorkspace(workspace);
  } else {
    // A reload may reuse the scoped HttpOnly session. Opening this URL in an
    // ordinary browser is still subject to its existing Desktop authentication.
    setApiWorkspace(undefined);
  }
  return api<PanelSnapshot>(ROOT);
}

export function PhonePanels({ language, snapshot }: PhonePanelEntry) {
  const strings = labels[language];
  const [panels, setPanels] = useState<ManagedPanel[]>();
  const [active, setActive] = useState<ManagedPanel>();
  const [failed, setFailed] = useState<"expired" | "failed">();

  useEffect(() => {
    let live = true;
    void snapshot
      .then((value) => {
        if (!live) return;
        setApiWorkspace(value.workspace);
        setPanels(
          value.panels.filter(
            (panel) => panel.bound && panel.enabled && panel.compatibility.supported,
          ),
        );
      })
      .catch((cause: unknown) => {
        if (live)
          setFailed(cause instanceof ApiError && cause.status === 401 ? "expired" : "failed");
      });
    return () => {
      live = false;
    };
  }, [snapshot]);

  return (
    <main lang={language} className="phone-panels">
      {failed ? (
        <p role="alert">{strings[failed]}</p>
      ) : active ? (
        <PanelHost
          key={active.id}
          panel={active}
          busy={false}
          embeddedOnPhone
          locale={language === "en" ? "en-US" : "zh-CN"}
          onClose={() => setActive(undefined)}
          onAuthLost={() => setFailed("expired")}
          onSubmitPrompt={async () => {
            throw new Error(strings.draft);
          }}
        />
      ) : (
        <>
          <h1>{strings.title}</h1>
          {!panels ? (
            <p role="status">{strings.loading}</p>
          ) : panels.length === 0 ? (
            <p>{strings.noPanels}</p>
          ) : (
            <ul>
              {panels.map((panel) => (
                <li key={panel.id}>
                  <button type="button" onClick={() => setActive(panel)}>
                    {(language === "zh" && panel.title["zh-CN"]) || panel.title.default}
                    {panel.description && <span>{panel.description}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </main>
  );
}
