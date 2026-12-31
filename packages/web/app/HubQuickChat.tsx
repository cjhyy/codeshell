import React from "react";
import { useWorkbenchLanguage } from "./workbench-i18n.js";
import { quickChatBusy, quickChatRunId, type QuickChatView } from "../src/session/client.js";
import { browserId } from "./auth.js";
import type { HubSessionLink } from "./hub-session/link.js";
import { hubSessionRows } from "./hub-session/rows.js";
import { useHubSessionText } from "./hub-session/text.js";
import { HubSessionTranscript } from "./HubSessionTranscript.js";
import "./hub-quick-chat.css";

type Props = { link: HubSessionLink; parent: string; available: boolean };

/** Keyed by the selected parent. Never move the main transcript or its composer. */
export function HubQuickChat({ link, parent, available }: Props) {
  const [open, setOpen] = React.useState(false);
  const t = useHubSessionText();
  return (
    <>
      <button
        type="button"
        className="library-button"
        disabled={!available}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {t("quickChat")}
      </button>
      {open && (
        <QuickChatDialog
          link={link}
          parent={parent}
          available={available}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function QuickChatDialog({ link, parent, available, close }: Props & { close(): void }) {
  const t = useHubSessionText();
  const { translate } = useWorkbenchLanguage();
  const title = React.useId();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const transcript = React.useRef<HTMLDivElement>(null);
  const follow = React.useRef(true);
  const input = React.useRef<HTMLTextAreaElement>(null);
  const current = React.useRef(false);
  const pending = React.useRef(false);
  const held = React.useRef<QuickChatView | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [draft, setDraft] = React.useState("");
  const uncertain = React.useRef<
    { operationId: string; inputId: string; text: string } | undefined
  >(undefined);
  const [chat, setChat] = React.useState<QuickChatView>();
  const feed = chat && link.quickFeed(chat);
  const run = chat && quickChatRunId(chat.view);
  const rows = feed ? hubSessionRows(feed) : [];

  React.useEffect(() => {
    const element = dialog.current!;
    current.current = true;
    element.showModal();
    return () => {
      current.current = false;
      element.close();
      void held.current?.handle.close().catch(() => {});
    };
  }, []);
  React.useLayoutEffect(() => {
    const pane = transcript.current;
    if (pane && follow.current) pane.scrollTop = pane.scrollHeight;
  });
  React.useEffect(() => {
    if (chat && !busy) input.current?.focus();
  }, [chat, busy]);

  const ready = available && !busy;
  const canSend = ready && chat && feed && (run || (!quickChatBusy(chat.view) && draft.trim()));
  const act = async () => {
    if (pending.current || !ready || (chat && !canSend)) return;
    pending.current = true;
    setBusy(true);
    setNotice("");
    try {
      if (!chat) {
        const opened = await link.openQuickChat(parent, () => current.current);
        if (!current.current) {
          if (opened?.kind === "open") await opened.handle.close();
          return;
        }
        if (opened?.kind === "open") {
          held.current = opened;
          setChat(opened);
        } else setNotice(t(opened ? "quickUnsupported" : "quickLost"));
      } else if (run) {
        const reply = await chat.handle.stop(run);
        if (!reply.stopped) setNotice(t("quickStopUnknown"));
      } else {
        follow.current = true;
        if (uncertain.current?.text !== draft) {
          uncertain.current = { operationId: browserId(), inputId: browserId(), text: draft };
        }
        const { receipt } = await chat.handle.submit(uncertain.current);
        if (receipt.status === "accepted" || receipt.status === "rejected") {
          uncertain.current = undefined;
          if (receipt.status === "rejected") setNotice(receipt.message);
          else setDraft("");
        } else setNotice(t("unconfirmed"));
      }
    } catch {
      setNotice(t(!chat ? "quickLost" : run ? "quickStopUnknown" : "unconfirmed"));
    } finally {
      pending.current = false;
      if (current.current) setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="hub-quick-chat"
      aria-labelledby={title}
      onCancel={close}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header>
        <strong id={title}>{t("quickChat")}</strong>
        <button className="ghost" type="button" aria-label={t("quickClose")} onClick={close}>
          ×
        </button>
      </header>
      <p>{t("quickPrivacy")}</p>
      {feed && (
        <div
          ref={transcript}
          className="transcript"
          tabIndex={0}
          onScroll={(e) => {
            const pane = e.currentTarget;
            follow.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 32;
          }}
        >
          {feed.hasOlder && (
            <button
              type="button"
              className="library-button"
              disabled={feed.loadingOlder}
              onClick={() => void feed.loadOlder?.().catch(() => setNotice(t("readFailed")))}
            >
              {t("loadMore")}
            </button>
          )}
          <HubSessionTranscript feed={feed} rows={rows} web scope={parent} />
        </div>
      )}
      {feed?.loadLatest && (
        <button
          type="button"
          className="library-button"
          onClick={() => {
            follow.current = true;
            void feed.loadLatest?.().catch(() => setNotice(t("readFailed")));
          }}
        >
          {translate("latestMessages")}
        </button>
      )}
      {chat && !feed && <p role="status">{t(available ? "quickLost" : "quickOffline")}</p>}
      {notice && <p role="status">{notice}</p>}
      {chat && (
        <textarea
          ref={input}
          rows={3}
          value={draft}
          aria-label={t("quickQuestion")}
          placeholder={t("quickQuestion")}
          disabled={!feed || busy}
          maxLength={512 * 1024}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              (e.metaKey || e.ctrlKey) &&
              !e.nativeEvent.isComposing &&
              !run
            ) {
              e.preventDefault();
              void act();
            }
          }}
        />
      )}
      <footer>
        <button
          type="button"
          className="library-button primary"
          disabled={chat ? !canSend : !ready}
          onClick={() => void act()}
        >
          {t(!chat ? (busy ? "loading" : "quickOpen") : run ? "quickStop" : "quickSend")}
        </button>
      </footer>
    </dialog>
  );
}
