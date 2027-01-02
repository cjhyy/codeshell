import React from "react";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { teamMessagePreview, type TeamEntry } from "../src/session/client.js";
import { teamEntryWords } from "../src/lib/teamWords.js";
import {
  botNameLimit,
  botSize,
  botListInfo,
  botTeamStatus,
  botOwnRequests,
  botStamp,
  botTone,
  botSpeaker,
  type BotMentionChoice,
  contactLabels,
  groupChoice,
  relayRequest,
  type MemberRequest,
  groupInfo,
  matchingChats,
  templateChoice,
  type BotChat,
  type BotTranscript,
  type BotFilter,
  type BotPerson,
} from "../src/lib/botChats.js";
import type { BotChats, BotStartAction } from "../src/hooks/useBotChats.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { MessageContent } from "./MessageContent.js";
import type { useLatestMessages } from "./useLatestMessages.js";
import { useWorkbenchLanguage } from "./workbench-i18n.js";

function useCopy() {
  const { language } = useWorkbenchLanguage();
  return (zh: string, en: string) => (language === "en" ? en : zh);
}

export function BotAvatar({ people }: { people: BotPerson[] }) {
  const actors = people.slice(0, 4);
  return (
    <span className="bc-avatar" aria-hidden="true" data-count={actors.length}>
      {actors.map(({ name, label, tone }, index) => {
        const [background, color] = botTone(name, tone);
        return (
          <span key={name + index} style={{ background, color }}>
            {Array.from(label.trim())[0]?.toLocaleUpperCase()}
          </span>
        );
      })}
      {!actors.length && <WorkbenchIcon name="chat" />}
    </span>
  );
}

function Sheet({
  title,
  children,
  close,
}: {
  title: string;
  children: React.ReactNode;
  close(): void;
}) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const t = useCopy();
  React.useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      className="bc-sheet"
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="bc-sheet-body">
        <header>
          <strong>{title}</strong>
          <button type="button" onClick={close} aria-label={t("关闭", "Close")}>
            ×
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export function BotModeSwitch({ bots }: { bots: BotChats }) {
  const t = useCopy();
  return (
    <div className="bc-switch" role="group" aria-label={t("导航模式", "Navigation mode")}>
      {[false, true].map((bot) => (
        <button
          key={String(bot)}
          type="button"
          aria-pressed={bots.enabled === bot}
          onClick={() => bots.setEnabled(bot)}
        >
          <WorkbenchIcon name={bot ? "chat" : "layers"} />
          {bot ? "Bot" : "Session"}
        </button>
      ))}
    </div>
  );
}

type Go = { bots: BotChats; start: BotStartAction; open(id: string): void };
function NewGroup({
  bots,
  start,
  close,
}: {
  bots: BotChats;
  start: BotStartAction;
  close(): void;
}) {
  const contacts = bots.groupContacts;
  const { teams } = bots.library;
  const labels = contactLabels(contacts);
  const [name, setName] = React.useState("");
  const [members, setMembers] = React.useState<string[]>([]);
  const [lead, setLead] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [templates, setTemplates] = React.useState(false);
  const t = useCopy();
  const [leadOnly, setLeadOnly] = React.useState(false);
  const selection = groupChoice(name, members, lead, contacts, leadOnly);
  function toggle(id: string) {
    const ids = members.includes(id) ? members.filter((n) => n !== id) : [...members, id];
    setMembers(ids);
    if (!ids.includes(lead)) setLead(ids[0] ?? "");
  }
  return (
    <Sheet title={t("发起群聊", "New group")} close={close}>
      <div className="bc-tabs" role="group" aria-label={t("对话方式", "Conversation style")}>
        <button aria-pressed={!leadOnly} onClick={() => setLeadOnly(false)}>
          {t("群聊", "Group chat")}
        </button>
        <button aria-pressed={leadOnly} onClick={() => setLeadOnly(true)}>
          {t("只和团长聊", "Lead only")}
        </button>
      </div>
      {leadOnly && (
        <small className="bc-lead-note">
          {t(
            "团长负责分工和汇总，也会转交成员的提问和审批。",
            "Your lead coordinates work and relays questions and approvals here.",
          )}
        </small>
      )}
      {teams.length > 0 && (
        <div className="bc-tabs">
          <button aria-pressed={!templates} onClick={() => setTemplates(false)}>
            {t("选择成员", "Choose members")}
          </button>
          <button aria-pressed={templates} onClick={() => setTemplates(true)}>
            {t("我的团队", "My teams")}
          </button>
        </div>
      )}
      {templates ? (
        <div className="bc-scroll">
          {teams.map((team) => (
            <button
              className="bc-row"
              key={team.id}
              onClick={() => {
                start(bots.projectId!, templateChoice(team, contacts, leadOnly), team.name);
                close();
              }}
            >
              <BotAvatar
                people={team.members.map((name) => ({
                  name,
                  label: labels.get(name) ?? name,
                  tone: contacts.find((c) => c.name === name)?.tone,
                }))}
              />
              <span>
                <b>{team.name}</b>
                <small>
                  {labels.get(team.lead)} · {team.members.length}
                  {t(" 人", " members")}
                  {team.stepCount ? " · " + team.stepCount + t(" 步", " steps") : ""}
                </small>
              </span>
              <span>›</span>
            </button>
          ))}
        </div>
      ) : (
        <>
          <input
            className="bc-field"
            aria-label={t("群聊名称", "Group name")}
            maxLength={botNameLimit}
            value={name}
            placeholder={t("群聊名称（可选）", "Group name (optional)")}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="bc-section">
            <strong>
              {t("群成员", "Members")} · {members.length}/{botSize}
            </strong>
            <small>{t("先选两人，再指定团长", "Choose at least two, then a lead")}</small>
          </div>
          {contacts.length > 8 && (
            <input
              className="bc-field"
              type="search"
              aria-label={t("搜索成员", "Search members")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("搜索成员", "Search members")}
            />
          )}
          <div className="bc-scroll">
            {contacts
              .filter((c) =>
                (c.name + " " + c.label).toLowerCase().includes(query.trim().toLowerCase()),
              )
              .map((c) => (
                <button
                  className="bc-row"
                  key={c.name}
                  aria-pressed={members.includes(c.name)}
                  disabled={members.length >= botSize && !members.includes(c.name)}
                  onClick={() => toggle(c.name)}
                >
                  <BotAvatar people={[c]} />
                  <span>
                    <b>{labels.get(c.name)}</b>
                    <small>{c.description ?? "@" + c.name}</small>
                  </span>
                  <span className="bc-check">{members.includes(c.name) ? "✓" : ""}</span>
                </button>
              ))}
          </div>
          <footer>
            {members.length > 0 && (
              <label>
                {t("团长", "Lead")}
                <select value={lead} onChange={(e) => setLead(e.target.value)}>
                  {members.map((n) => (
                    <option key={n} value={n}>
                      {labels.get(n)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              className="bc-primary"
              disabled={selection?.kind !== "group"}
              onClick={() => {
                if (selection?.kind === "group") {
                  start(bots.projectId!, selection, selection.name);
                  close();
                }
              }}
            >
              {leadOnly ? t("与团长开始对话", "Chat with lead") : t("开始群聊", "Start group")}
            </button>
          </footer>
        </>
      )}
    </Sheet>
  );
}

export function BotList({ bots, start, open }: Go) {
  const t = useCopy();
  const [query, setQuery] = React.useState("");
  const [filter, setFilter] = React.useState<BotFilter>("all");
  const [group, setGroup] = React.useState(false);
  const [limit, setLimit] = React.useState(60);
  const results = matchingChats(bots.chats, filter, query);
  const shown = results.slice(0, limit);
  const active = results.find((chat) => chat.active);
  if (active && !shown.includes(active)) shown.push(active);
  const project = bots.projectId;
  return (
    <div className="bc-list">
      <div className="bc-project">
        <WorkbenchIcon name="folder" />
        {bots.projects.length > 1 ? (
          <select
            value={project}
            aria-label={t("聊天项目", "Chat project")}
            onChange={(e) => bots.selectProject(e.target.value)}
          >
            {bots.projects.map((p) => (
              <option value={p.projectId} key={p.projectId}>
                {p.name}
              </option>
            ))}
          </select>
        ) : (
          <span>{bots.project?.name ?? t("暂无项目", "No project")}</span>
        )}
        <button
          className="bc-refresh"
          aria-label={t("刷新联系人", "Refresh contacts")}
          onClick={bots.refresh}
        >
          ↻
        </button>
      </div>
      <div className="bc-search">
        <label>
          <WorkbenchIcon name="search" />
          <input
            type="search"
            placeholder={t("搜索联系人与群聊", "Search chats")}
            aria-label={t("搜索联系人与群聊", "Search chats")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(60);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
          />
        </label>
        <button
          aria-label={t("发起群聊", "New group")}
          title={t("发起群聊", "New group")}
          onClick={() => setGroup(true)}
          disabled={bots.groupContacts.length < 2}
        >
          <WorkbenchIcon name="plus" />
        </button>
      </div>
      <div className="bc-tabs">
        {(["all", "direct", "group"] as const).map((key, i) => (
          <button
            key={key}
            aria-pressed={key === filter}
            onClick={() => {
              setFilter(key);
              setLimit(60);
            }}
          >
            {[t("全部", "All"), t("单聊", "Direct"), t("群聊", "Groups")][i]}
          </button>
        ))}
      </div>
      <div className="bc-scroll">
        {bots.failed && (
          <button className="bc-note" onClick={bots.refresh}>
            {t("暂时无法读取数字人，点击重试", "Could not load bots. Retry")}
          </button>
        )}
        {shown.map((chat) => {
          const row = chat.row;
          const { pending, running, hasDraft, preview } = botListInfo(chat, t);
          return (
            <button
              key={chat.key}
              className="bc-row"
              data-bot-row={chat.key}
              aria-current={chat.active || undefined}
              disabled={!row && !chat.enabled && !chat.draft}
              onClick={() => {
                if (row) open(row.sessionId);
                else if (chat.draft && chat.active) open("");
                else if (chat.draft && chat.resumeKey && project)
                  start(project, chat.draft, chat.title, chat.resumeKey);
                else if (project)
                  start(project, { kind: "direct", profile: chat.people[0]!.name }, chat.title);
              }}
            >
              <BotAvatar people={chat.leadOnly ? chat.people.slice(0, 1) : chat.people} />
              <span>
                <b>{chat.title}</b>
                <small data-running={running}>
                  {hasDraft && <span className="bc-draft">[{t("草稿", "Draft")}] </span>}
                  {preview}
                </small>
              </span>
              {row && (
                <span className="bc-meta">
                  <time>{botStamp(row.lastActivityAt, t("zh-CN", "en-GB"))}</time>
                  {pending > 0 ? (
                    <em>{pending}</em>
                  ) : chat.kind === "group" ? (
                    <WorkbenchIcon name="layers" />
                  ) : null}
                </span>
              )}
            </button>
          );
        })}
        {limit < results.length && (
          <button className="bc-note" onClick={() => setLimit((n) => n + 60)}>
            {t("显示更多", "Show more")}
          </button>
        )}
        {!results.length && !bots.failed && (
          <p className="bc-note" role="status">
            {!project
              ? t("请在 Host 中打开项目", "Open a project on the host")
              : !bots.ready
                ? t("等待连接…", "Waiting for connection…")
                : bots.loading
                  ? t("正在同步联系人…", "Loading contacts…")
                  : !bots.library.contacts.length
                    ? t(
                        "在电脑的数字人库添加联系人后，回到这里刷新。",
                        "Add contacts in the host library, then refresh.",
                      )
                    : query
                      ? t("没有找到相关聊天", "No matches")
                      : t("点击 ＋ 发起群聊", "Use + to start a group")}
          </p>
        )}
      </div>
      {group && project && bots.ready && bots.groupContacts.length >= 2 && (
        <NewGroup key={bots.scope} bots={bots} start={start} close={() => setGroup(false)} />
      )}
    </div>
  );
}

export function RelayHeader({ chat, request }: { chat?: BotChat; request: MemberRequest }) {
  const t = useCopy();
  const member = relayRequest(chat, request);
  if (!chat || !member) return null;
  return (
    <div className="bc-relay" data-bot-relay="">
      <BotAvatar people={chat.people.slice(0, 1)} />
      {chat.people[0]?.label}
      {t(" 代为转达 · ", " relayed a request from ")}
      {contactLabels(chat.people).get(member.name) ?? member.label}
    </div>
  );
}

export function BotTaskBar({ bots, open, held }: Go & { held: readonly MemberRequest[] }) {
  const t = useCopy();
  const chat = bots.current;
  if (!chat || chat.parentGroup) return null;
  const waiting = botOwnRequests(chat, held);
  if (!waiting.length) return null;
  return (
    <div className="bc-waiting" role="group" aria-label={t("群内待处理", "Group requests")}>
      {waiting.map(({ row, name, label }) => (
        <button
          type="button"
          key={row.sessionId}
          onClick={() => open(row.sessionId)}
          data-bot-waiting={name}
        >
          <BotAvatar people={[chat.people.find((p) => p.name === name) ?? { name, label }]} />
          <span>
            {chat.people.filter((p) => p.label === label).length > 1 ? label + " · " + name : label}
          </span>
          {row.pendingApprovals
            ? t("等待审批", "Needs approval")
            : t("有问题等你回答", "Has a question")}
          <span aria-hidden="true">›</span>
        </button>
      ))}
    </div>
  );
}

function GroupDetails({ bots, start, open, chat, close }: Go & { chat: BotChat; close(): void }) {
  const t = useCopy();
  const { members, steps, tasks, finished, progress } = groupInfo(
    chat,
    bots.chats,
    bots.unavailable,
    t,
  );
  return (
    <>
      <h3 className="bc-info-heading">
        {chat.leadOnly ? t("团队成员", "Team members") : t("群成员", "Members")}
        <small>
          {chat.leadOnly
            ? t("由团长转达提问与审批", "Requests come through the lead")
            : t("点击头像单聊", "Choose a member to message")}
        </small>
      </h3>
      <div className="bc-people">
        {members.map(({ person, label, direct, role }) =>
          chat.leadOnly ? (
            <div key={person.name} title={label + " · @" + person.name}>
              <BotAvatar people={[person]} />
              <span>{label}</span>
              {role && <small>{role}</small>}
            </div>
          ) : (
            <button
              key={person.name}
              type="button"
              disabled={!direct?.enabled && !direct?.row}
              title={label + " · @" + person.name}
              aria-label={[t("单聊", "Message"), label, role].filter(Boolean).join(" · ")}
              onClick={() => {
                if (direct?.row) open(direct.row.sessionId);
                else if (direct?.resumeKey && direct.draft)
                  start(bots.projectId!, direct.draft, direct.title, direct.resumeKey);
                else start(bots.projectId!, { kind: "direct", profile: person.name }, label);
                close();
              }}
            >
              <BotAvatar people={[person]} />
              <span>{label}</span>
              {role && <small>{role}</small>}
            </button>
          ),
        )}
      </div>
      {progress && (
        <p className="bc-note" role="status" data-team-progress="">
          {progress}
        </p>
      )}
      {steps?.length ? (
        <>
          <h3 className="bc-info-heading">{t("协作顺序", "Workflow")}</h3>
          <ol className="bc-steps">
            {steps.map((step, i) => (
              <li key={i} data-done={i < finished || undefined}>
                <span aria-hidden="true">{i + 1}</span>
                {step}
              </li>
            ))}
          </ol>
        </>
      ) : null}
      {!chat.leadOnly && !!tasks.length && (
        <>
          <h3 className="bc-info-heading">{t("群内任务", "Group tasks")}</h3>
          {tasks.map(({ person, label, row, status, waiting }) => (
            <button
              type="button"
              key={row.sessionId}
              data-bot-task={person.name}
              className="bc-row bc-task"
              onClick={() => {
                open(row.sessionId);
                close();
              }}
            >
              <BotAvatar people={[person]} />
              <span>
                <b>{label}</b>
                <small>@{person.name}</small>
              </span>
              <small data-waiting={waiting}>{status} ›</small>
            </button>
          ))}
        </>
      )}
    </>
  );
}

type TranscriptNavigation = Pick<
  ReturnType<typeof useLatestMessages>,
  "listRef" | "pauseFollowing" | "resume"
>;

/** Revealing activity above a long final reply can otherwise leave the screen
 * unchanged. Only move on a deliberate toggle from the tail of this chat. */
function useActivityNavigation(chat: BotChat | undefined, navigation: TranscriptNavigation) {
  const requested = React.useRef<string | undefined>(undefined);
  const jumped = React.useRef<string | undefined>(undefined);
  const { listRef, pauseFollowing, resume } = navigation;
  React.useLayoutEffect(() => {
    const key = requested.current;
    requested.current = undefined;
    const list = listRef.current;
    if (!list || !key || key !== chat?.key) return;
    if (chat.activityHidden) {
      if (jumped.current === key) resume();
      jumped.current = undefined;
      return;
    }
    const records = list.querySelectorAll<HTMLElement>(".bc-exchange");
    const record = records[records.length - 1]?.closest(".bc-bubble");
    if (!record) return;
    const offset = record.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 0 || offset > list.clientHeight - 64) {
      jumped.current = key;
      pauseFollowing();
      list.scrollTop += offset - 16;
    }
  }, [chat?.key, chat?.activityHidden, listRef, pauseFollowing, resume]);
  return () => {
    const list = listRef.current;
    if (
      list &&
      (!chat?.activityHidden || list.scrollHeight - list.scrollTop - list.clientHeight < 32)
    )
      requested.current = chat?.key;
    chat?.toggleActivity?.();
  };
}

export function BotTitle({
  bots,
  start,
  open,
  navigation,
}: Go & { navigation: TranscriptNavigation }) {
  const t = useCopy();
  const [details, setDetails] = React.useState(false);
  const chat = bots.current;
  const toggle = useActivityNavigation(chat, navigation);
  if (!chat) return <strong className="bc-title">Bot</strong>;
  const parent = chat.parentGroup;
  if (parent)
    return (
      <button
        className="bc-title"
        onClick={() => open(parent.sessionId)}
        aria-label={t("返回群聊", "Back to group") + " · " + parent.title}
      >
        <BotAvatar people={chat.leadOnly ? chat.people.slice(0, 1) : chat.people} />
        <span>
          <b>{chat.title}</b>
          <small>
            {t("群内任务", "Group task")} · {parent.title}
          </small>
        </span>
        <span className="bc-task-back">{t("返回群聊", "Back to group")}</span>
      </button>
    );
  const group = chat.kind === "group";
  const number =
    group && !chat.leadOnly && chat.people.length >= 2 && !bots.loadingGroup && !bots.legacyGroup
      ? " (" + chat.people.length + ")"
      : "";
  const unavailable = !!chat.draft && !chat.enabled && !chat.history.length;
  const status = botTeamStatus(chat, t);
  const activityLabel = chat.activityHidden
    ? t("协作记录", "Team activity")
    : t("收起记录", "Hide activity");
  return (
    <>
      <button
        className="bc-title"
        aria-haspopup="dialog"
        disabled={unavailable}
        onClick={() => setDetails(true)}
      >
        <BotAvatar people={chat.leadOnly ? chat.people.slice(0, 1) : chat.people} />
        <span>
          <b>
            {chat.title}
            {number}
          </b>
          <small>
            {bots.draftIssue
              ? t("草稿已保留", "Draft kept")
              : chat.leadOnly
                ? t("团长 · ", "Lead · ") + chat.people[0]?.label
                : group
                  ? chat.stepCount
                    ? chat.stepCount + t(" 步工作流", " steps")
                    : t("群聊", "Group")
                  : t("单聊", "Direct")}{" "}
            {status ? (
              <span role="status" className={status.pending ? "bc-pending" : "bc-working"}>
                · {status.text}
              </span>
            ) : (
              bots.project && "· " + bots.project.name
            )}
          </small>
        </span>
        {!unavailable && !chat.toggleActivity && <span aria-hidden="true">•••</span>}
      </button>
      {chat.toggleActivity && (
        <button
          type="button"
          className="bc-activity"
          aria-expanded={!chat.activityHidden}
          aria-label={activityLabel}
          title={activityLabel}
          onClick={toggle}
        >
          <WorkbenchIcon name="history" />
          <span>{activityLabel}</span>
        </button>
      )}
      {details && !unavailable && (
        <Sheet
          title={
            chat.leadOnly
              ? t("团队信息", "Team info")
              : group
                ? t("群聊信息", "Group info")
                : t("聊天信息", "Chat info")
          }
          close={() => setDetails(false)}
        >
          <div className="bc-profile">
            <BotAvatar people={chat.leadOnly ? chat.people.slice(0, 1) : chat.people} />
            <strong>
              {chat.title}
              {number}
            </strong>
            {chat.description && <p>{chat.description}</p>}
          </div>
          <div className="bc-scroll">
            {chat.localDrafts?.map(({ key, start: choice, at, preview }, index) => (
              <button
                className="bc-row"
                key={key}
                onClick={() => {
                  start(bots.projectId!, choice, chat.title, key);
                  setDetails(false);
                }}
              >
                <span className="bc-draft">{t("草稿", "Draft")}</span>
                <span>
                  <b>
                    {t("继续编辑", "Resume draft")}
                    {chat.localDrafts!.length > 1 ? " " + (index + 1) : ""}
                  </b>
                  <small>{preview || t("附件", "Attachment")}</small>
                </span>
                <small>{botStamp(at, t("zh-CN", "en-GB"))}</small>
              </button>
            ))}
            {group ? (
              <GroupDetails
                bots={bots}
                start={start}
                open={open}
                chat={chat}
                close={() => setDetails(false)}
              />
            ) : (
              chat.history.map((row) => (
                <button
                  className="bc-row"
                  key={row.sessionId}
                  aria-current={row.sessionId === chat.row?.sessionId || undefined}
                  onClick={() => {
                    open(row.sessionId);
                    setDetails(false);
                  }}
                >
                  <WorkbenchIcon name="history" />
                  <span>
                    <b>{row.title}</b>
                  </span>
                  <small>{botStamp(row.lastActivityAt)}</small>
                </button>
              ))
            )}
          </div>
          {!group && chat.enabled && (
            <footer>
              <button
                className="bc-primary"
                onClick={() => {
                  start(
                    bots.projectId!,
                    { kind: "direct", profile: chat.people[0]!.name },
                    chat.title,
                  );
                  setDetails(false);
                }}
              >
                {t("新开对话", "New chat")}
              </button>
            </footer>
          )}
        </Sheet>
      )}
    </>
  );
}

export function BotGreeting({ chat, show }: { chat?: BotChat; show(): void }) {
  const t = useCopy();
  return (
    <div className="bc-greeting">
      {chat ? <BotAvatar people={chat.people} /> : <WorkbenchIcon name="chat" />}
      <strong>{chat?.title ?? t("选择聊天", "Choose a chat")}</strong>
      <p>
        {chat?.kind === "group"
          ? [...contactLabels(chat.people).values()].join(t("、", ", "))
          : chat?.description}
      </p>
      {!chat && (
        <button className="bc-primary" onClick={show}>
          {t("查看联系人", "Open contacts")}
        </button>
      )}
    </div>
  );
}

export function BotMentionButton({
  bots,
  choice,
  change,
}: {
  bots: BotChats;
  choice: BotMentionChoice;
  change(s: string): void;
}) {
  const t = useCopy();
  const [picked, setPicked] = React.useState<string[]>();
  const title = t("选择回复成员", "Choose who replies");
  return (
    <>
      <button
        className="bc-mention"
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        onClick={() => setPicked(choice.selected)}
      >
        @{!!choice.selected.length && <sup>{choice.selected.length}</sup>}
      </button>
      {picked && (
        <Sheet title={title} close={() => setPicked(undefined)}>
          <div className="bc-scroll">
            {choice.peers.map((actor) => (
              <button
                key={actor.name}
                className="bc-row"
                aria-pressed={picked.includes(actor.name)}
                disabled={bots.unavailable.includes(actor.name)}
                onClick={() =>
                  setPicked(
                    picked.includes(actor.name)
                      ? picked.filter((n) => n !== actor.name)
                      : [...picked, actor.name],
                  )
                }
              >
                <BotAvatar people={[actor]} />
                <span>
                  <b>{actor.label}</b>
                  <small>
                    @{actor.name}
                    {bots.unavailable.includes(actor.name) ? t(" · 不可用", " · Unavailable") : ""}
                  </small>
                </span>
                <span className="bc-check">{picked.includes(actor.name) ? "✓" : ""}</span>
              </button>
            ))}
          </div>
          <footer>
            <small>{t("未点名时由团长分配", "The lead assigns unaddressed messages")}</small>
            <button
              className="bc-primary"
              onClick={() => {
                setPicked(undefined);
                change(choice.commit(picked));
              }}
            >
              {t("完成", "Done")}
            </button>
          </footer>
        </Sheet>
      )}
    </>
  );
}

function ExchangeText({ body, report }: { body: string; report: boolean }) {
  const t = useCopy();
  const [expanded, setExpanded] = React.useState(false);
  const preview = teamMessagePreview(body, report);
  return (
    <>
      {preview && !expanded ? (
        preview
      ) : report ? (
        <MessageContent text={body} showCopy={false} />
      ) : (
        body
      )}
      {preview && (
        <button
          type="button"
          className="bc-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t("收起全文", "Show less") : t("展开全文", "Read more")}
        </button>
      )}
    </>
  );
}

/** A member without a seat in the public roster still goes by its name. */
const speaker = (chat: BotTranscript, actor: TeamEntry["sender"]): BotPerson =>
  botSpeaker(chat, actor) ?? { name: actor.profileName, label: actor.label };

export function BotBubble({
  item,
  entry,
  chat,
  children,
}: {
  item: SessionItem;
  /** The card the Host's team record makes of this item. */
  entry?: TeamEntry;
  chat: BotTranscript;
  children: React.ReactNode;
}) {
  const t = useCopy();
  if (chat.activityHidden && (entry || item.type === "toolCall" || item.type === "subAgent"))
    return null;
  if (!entry && item.type === "subAgent" && item.agentId?.startsWith("session-message-"))
    return (
      <details className="bc-process">
        <summary>{t("成员任务记录", "Member task details")}</summary>
        {children}
      </details>
    );
  if (
    !entry &&
    item.type === "toolCall" &&
    item.status === "completed" &&
    !item.error &&
    !item.isError &&
    !item.withheld
  ) {
    return (
      <details className="bc-process">
        <summary>
          {item.toolName === "ToolSearch"
            ? t("已查找工具", "Tool lookup")
            : (item.toolName ?? t("操作记录", "Action"))}
        </summary>
        {children}
      </details>
    );
  }
  if (!entry && item.type !== "agentMessage") return <>{children}</>;
  const person = entry ? speaker(chat, entry.sender) : botSpeaker(chat);
  const dispatch = entry?.kind === "dispatch" ? entry : undefined;
  const target = dispatch?.target && speaker(chat, dispatch.target);
  if (!person) return <>{children}</>;
  const words = entry && teamEntryWords(entry, t);
  const outcome = dispatch?.outcome && dispatch.item[dispatch.outcome]?.text;
  return (
    <div className="bc-bubble">
      <BotAvatar people={[person]} />
      <div>
        <small>
          {person.label}
          {chat.receipts && !entry && chat.activityHidden === undefined && (
            <span className="bc-lead-badge">{t("团长", "Lead")}</span>
          )}
          {target ? " → " + target.label : ""}
          {(dispatch || entry?.status === "memberQuestion" || entry?.status === "progressNote") &&
            words?.status && <span data-team-status={entry?.status}>{" · " + words.status}</span>}
          {item.startedAt ? "　" + botStamp(item.startedAt) : ""}
        </small>
        {entry && words ? (
          <div className="bc-exchange" data-kind={entry.status ?? "plain"}>
            {words.unfinished && <strong>{t("未完成", "Not completed")}</strong>}
            {entry.body && !words.unfinished ? (
              <ExchangeText body={entry.body} report={entry.kind === "report"} />
            ) : (
              entry.body || (entry.status === "reply" && t("成员已回复", "Member replied"))
            )}
            {dispatch?.handoff && (
              <details className="bc-handoff">
                <summary>{t("交接背景", "Handoff")}</summary>
                {dispatch.handoff}
              </details>
            )}
            {words.detail && <p data-team-detail={dispatch?.detail}>{words.detail}</p>}
            {outcome && (
              <div data-team-outcome="">
                <ExchangeText body={outcome} report={false} />
              </div>
            )}
            <details>
              <summary>{t("查看记录", "Details")}</summary>
              {children}
            </details>
          </div>
        ) : (
          children
        )}
      </div>
    </div>
  );
}
