import React, { useLayoutEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { useT } from "../i18n";
import type { SessionStatus } from "../sessionStatus";
import { TeamChatContext, type TeamChat, type TeamComposer, type TeamPanelPage } from "./teamChat";
import {
  asksInOwnChat,
  teamPresentation,
  type MemberRequest,
  type TeamPresentation,
} from "./teamPresentation";
import { BotChatContext } from "./botChatContext";
import { TeamSessionBar } from "./TeamSessionBar";
import { TeamPanel } from "./TeamPanel";
import { teamProgress } from "@cjhyy/code-shell-session-client";
import { workbenchClient } from "../session-connection";
import { useTeamRun } from "./useTeamRun";

const none: readonly MemberRequest[] = [];

export function TeamConversation({
  botIdentity = null,
  team,
  sessionMessages,
  ordinal,
  models,
  activeId,
  sessions,
  held = none,
  statusFor,
  onSelect,
  children,
}: {
  botIdentity?: React.ContextType<typeof BotChatContext>;
  team?: TeamView;
  sessionMessages?: boolean;
  ordinal?: number;
  models?: TeamChat["models"];
  activeId: string | null;
  sessions: readonly SessionSummary[];
  /** The live approvals and questions of every Session. */
  held?: readonly MemberRequest[];
  statusFor(id: string): SessionStatus | undefined;
  onSelect(id: string): void;
  children: React.ReactNode;
}) {
  const presentation =
    team && activeId && teamPresentation(team, activeId, sessions, statusFor, sessionMessages);
  // Keep the same provider and composer mounted across mode switches.
  if (!presentation)
    return <BotChatContext.Provider value={botIdentity}>{children}</BotChatContext.Provider>;
  return (
    <BotChatContext.Provider value={botIdentity}>
      <Conversation
        key={presentation.team.leadSessionId}
        data={presentation}
        ordinal={ordinal}
        models={models}
        held={held}
        onSelect={onSelect}
      >
        {children}
      </Conversation>
    </BotChatContext.Provider>
  );
}

/** The main composer and feed keep their position in the React tree while
 * browsing participants. Only the selected, visible peer owns a watch. */
function Conversation({
  data,
  ordinal,
  models,
  held,
  onSelect,
  children,
}: {
  data: TeamPresentation;
  models?: TeamChat["models"];
  ordinal?: number;
  held: readonly MemberRequest[];
  onSelect(id: string): void;
  children: React.ReactNode;
}) {
  const { t } = useT();
  const root = useRef<HTMLDivElement>(null);
  const composer = useRef<TeamComposer | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const restoreTrigger = useRef(false);
  const [split, setSplit] = useState(false);
  const bot = React.useContext(BotChatContext);
  const [activity, setActivity] = useState(false);
  const [selected, setSelected] = useState<TeamPanelPage>();
  const run = useTeamRun(workbenchClient(), data.active.lead ? data.lead.row.directory : undefined);
  const focusOpener = () => {
    const opener = trigger.current;
    // A status counter can disappear while the side panel is open.
    const target =
      opener && root.current?.contains(opener)
        ? opener
        : root.current?.querySelector<HTMLElement>("[data-team-members]");
    target?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => setSplit(element.clientWidth >= 872);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const visible =
    data.active.lead &&
    (typeof selected !== "object" || data.members.some((m) => m.sessionId === selected.sessionId));
  const page = visible ? selected : undefined;
  useLayoutEffect(() => {
    if (!visible) setSelected(undefined);
  }, [visible]);

  const chat: TeamChat = {
    ...data,
    ...(bot &&
      data.team.leadOnly &&
      data.active.lead && {
        activityHidden: !activity,
        toggleActivity: () => setActivity((shown) => !shown),
      }),
    models,
    held,
    page,
    run,
    progress: teamProgress(
      run,
      data.team.steps?.map((step) => step.members),
    ),
    composer,
    show(next) {
      if (!data.active.lead) return;
      if (!page) {
        restoreTrigger.current = false;
        const active = root.current?.ownerDocument.activeElement;
        trigger.current = active instanceof HTMLElement ? active : null;
      }
      setSelected(next);
    },
    close() {
      restoreTrigger.current = !split;
      setSelected(undefined);
      if (split) focusOpener();
    },
    select(id) {
      const member = data.members.find((m) => m.sessionId === id);
      if (id !== data.lead.sessionId && !member) return;
      // The lead speaks for its members here, except for what they ask in their own chats.
      const own = member && asksInOwnChat(data.team, member, held);
      if (bot && data.team.leadOnly && data.active.lead && member && !own) return;
      setSelected(undefined);
      if (id !== data.active.sessionId) onSelect(id);
    },
    insert(input) {
      if (!composer.current || ("mention" in input && !data.canMention)) return;
      if (!split) setSelected(undefined);
      composer.current(input);
    },
    mention(id) {
      const member = data.members.find((m) => m.sessionId === id);
      if (member) chat.insert({ mention: member.label });
    },
  };
  return (
    <TeamChatContext.Provider value={chat}>
      <div
        ref={root}
        data-lead-only={chat.activityHidden || undefined}
        data-team-conversation={data.active.lead ? "group" : "private"}
        className="@container/team flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <TeamSessionBar chat={chat} ordinal={ordinal} />
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
          {page &&
            (split ? (
              <aside
                aria-label={t("digitalHumans.chat.panel")}
                className="flex w-[36%] min-w-[340px] max-w-[480px] shrink-0 flex-col border-l border-border/70 bg-background"
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
                    e.stopPropagation();
                    chat.close();
                  }
                }}
              >
                <TeamPanel chat={chat} page={page} />
              </aside>
            ) : (
              <Dialog
                open
                onOpenChange={(open) => {
                  if (!open) chat.close();
                }}
              >
                <DialogContent
                  className="flex h-[min(42rem,90dvh)] flex-col gap-0 overflow-hidden rounded-2xl p-0"
                  aria-describedby={undefined}
                  showClose={false}
                  onCloseAutoFocus={(event) => {
                    // The focus trap is still active in close(). Return to
                    // the opener only on dismissal, never on a mention,
                    // switch to a direct chat or resize to the side panel.
                    event.preventDefault();
                    if (!restoreTrigger.current) return;
                    restoreTrigger.current = false;
                    focusOpener();
                  }}
                >
                  <DialogTitle className="sr-only">{t("digitalHumans.chat.panel")}</DialogTitle>
                  <TeamPanel chat={chat} page={page} />
                </DialogContent>
              </Dialog>
            ))}
        </div>
      </div>
    </TeamChatContext.Provider>
  );
}
