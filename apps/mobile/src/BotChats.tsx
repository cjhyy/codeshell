import { createContext, useContext, useState, type ReactNode } from "react";
import Feather from "@expo/vector-icons/Feather";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { teamMessagePreview, type TeamEntry } from "@cjhyy/code-shell-session-client";
import { teamEntryWords } from "@codeshell/web/lib/teamWords";
import { type BotChats, type BotStartAction } from "@codeshell/web/hooks/useBotChats";
import {
  botListInfo,
  botTeamStatus,
  botOwnRequests,
  relayRequest,
  type MemberRequest,
  botStamp,
  botSpeaker,
  botNameLimit,
  botSize,
  matchingChats,
  type BotMentionChoice,
  groupChoice,
  groupInfo,
  contactLabels,
  templateChoice,
  type BotPerson,
  type BotChat,
  type BotTranscript,
  type BotFilter,
} from "@codeshell/web/lib/botChats";
import { Portrait } from "./BotPortrait";
import { MarkdownBody } from "./MarkdownBody";
import { usePhoneLanguage } from "./phone-language";
import { colors, light, ui } from "./theme";
import { SessionSearch } from "./SessionSearch";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";

function useCopy() {
  const { language } = usePhoneLanguage();
  return (zh: string, en: string) => (language === "en" ? en : zh);
}

export function BotModeSwitch({ bots }: { bots: BotChats }) {
  return (
    <View style={styles.switch} accessibilityRole="tablist">
      {[false, true].map((bot) => (
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel={bot ? "Bot" : "Session"}
          key={String(bot)}
          accessibilityState={{ selected: bot === bots.enabled }}
          onPress={() => bots.setEnabled(bot)}
          style={[styles.mode, bot === bots.enabled && styles.selected]}
        >
          <Feather
            name={bot ? "message-circle" : "layers"}
            size={16}
            color={bot === bots.enabled ? (bot ? colors.ok : colors.text) : colors.muted}
          />
          <Text
            style={[
              styles.modeLabel,
              bot === bots.enabled && { color: bot ? colors.ok : colors.text },
            ]}
          >
            {bot ? "Bot" : "Session"}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function PersonRow({
  people,
  title,
  caption,
  hint,
  end,
  checked,
  disabled,
  onPress,
  active,
}: {
  people: BotPerson[];
  title: string;
  caption?: ReactNode;
  hint?: string;
  end?: ReactNode;
  checked?: boolean;
  active?: boolean;
  disabled?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole={checked === undefined ? "button" : "checkbox"}
      disabled={disabled}
      accessibilityState={{ disabled, checked, selected: active }}
      accessibilityLabel={title}
      accessibilityHint={hint}
      style={({ pressed }) => [
        styles.row,
        active && styles.highlight,
        pressed && styles.pressed,
        disabled && { opacity: 0.54 },
      ]}
      onPress={onPress}
    >
      <Portrait people={people} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={styles.name} numberOfLines={1}>
          {title}
        </Text>
        {!!caption && (
          <Text style={ui.muted} numberOfLines={1}>
            {caption}
          </Text>
        )}
      </View>
      {end}
      {checked !== undefined && (
        <Feather
          name={checked ? "check-circle" : "circle"}
          color={checked ? colors.ok : colors.muted}
          size={21}
        />
      )}
    </Pressable>
  );
}
function Action({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      style={({ pressed }) => [styles.action, (pressed || disabled) && { opacity: 0.48 }]}
      onPress={onPress}
    >
      <Text style={{ fontSize: 16, fontWeight: "600", color: "#fff" }}>{label}</Text>
    </Pressable>
  );
}

type Navigation = { bots: BotChats; start: BotStartAction; open(id?: string): void };
function GroupSheet({
  bots,
  start,
  close,
}: {
  bots: BotChats;
  start: BotStartAction;
  close(): void;
}) {
  const t = useCopy();
  const [picks, setPicks] = useState<string[]>([]);
  const [lead, setLead] = useState("");
  const [title, setTitle] = useState("");
  const [query, setQuery] = useState("");
  const [useTemplate, setTemplate] = useState(false);
  const contacts = bots.groupContacts;
  const { teams } = bots.library;
  const labels = contactLabels(contacts);
  const [leadOnly, setLeadOnly] = useState(false);
  const group = groupChoice(title, picks, lead, contacts, leadOnly);
  return (
    <WorkbenchSheet
      title={t("发起群聊", "New group")}
      subtitle={bots.project?.name ?? ""}
      side="full"
      onClose={close}
    >
      <KeyboardAvoidingBox style={styles.flex}>
        <View style={styles.tabs}>
          {[false, true].map((only) => (
            <Pressable
              key={String(only)}
              accessibilityRole="button"
              accessibilityState={{ selected: leadOnly === only }}
              onPress={() => setLeadOnly(only)}
              style={[styles.mode, leadOnly === only && styles.highlight]}
            >
              <Text style={styles.name}>
                {only ? t("只和团长聊", "Lead only") : t("群聊", "Group chat")}
              </Text>
            </Pressable>
          ))}
        </View>
        {leadOnly && (
          <Text style={[ui.muted, { paddingHorizontal: 16, paddingBottom: 8 }]}>
            {t(
              "团长负责分工和汇总，也会转交成员的提问和审批。",
              "Your lead coordinates work and relays questions and approvals here.",
            )}
          </Text>
        )}
        {!!teams.length && (
          <View style={styles.tabs}>
            {[false, true].map((flag) => (
              <Pressable
                key={String(flag)}
                accessibilityRole="tab"
                accessibilityState={{ selected: flag === useTemplate }}
                onPress={() => setTemplate(flag)}
                style={[styles.mode, useTemplate === flag && styles.highlight]}
              >
                <Text style={styles.name}>
                  {flag ? t("我的团队", "My teams") : t("选择成员", "Members")}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        {useTemplate ? (
          <FlatList
            data={teams}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => (
              <PersonRow
                title={item.name}
                people={item.members.map((name) => ({
                  name,
                  label: labels.get(name) ?? name,
                  tone: contacts.find((c) => c.name === name)?.tone,
                }))}
                caption={[
                  labels.get(item.lead),
                  item.members.length + t(" 人", " members"),
                  item.stepCount ? item.stepCount + t(" 步", " steps") : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                onPress={() => {
                  close();
                  start(bots.projectId!, templateChoice(item, contacts, leadOnly), item.name);
                }}
              />
            )}
          />
        ) : (
          <>
            <TextInput
              style={styles.field}
              placeholderTextColor={colors.muted}
              placeholder={t("群聊名称（可选）", "Group name (optional)")}
              value={title}
              onChangeText={setTitle}
              maxLength={botNameLimit}
              accessibilityLabel={t("群聊名称", "Group name")}
            />
            {contacts.length > 8 && (
              <View style={{ paddingHorizontal: 16 }}>
                <SessionSearch
                  label={t("搜索成员", "Find people")}
                  placeholder={t("搜索成员", "Find people")}
                  value={query}
                  onChange={setQuery}
                />
              </View>
            )}
            <Text style={styles.hint}>
              {t("群成员", "Members")} · {picks.length}/{botSize}
            </Text>
            <FlatList
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              data={contacts.filter((c) =>
                (c.name + " " + c.label).toLowerCase().includes(query.trim().toLowerCase()),
              )}
              keyExtractor={(c) => c.name}
              renderItem={({ item: c }) => (
                <PersonRow
                  title={labels.get(c.name)!}
                  people={[c]}
                  caption={c.description ?? "@" + c.name}
                  checked={picks.includes(c.name)}
                  disabled={picks.length >= botSize && !picks.includes(c.name)}
                  onPress={() => {
                    const next = picks.includes(c.name)
                      ? picks.filter((id) => id !== c.name)
                      : [...picks, c.name];
                    setPicks(next);
                    if (!next.includes(lead)) setLead(next[0] ?? "");
                  }}
                />
              )}
            />
            {!!picks.length && (
              <View style={styles.lead}>
                <Text style={ui.muted}>{t("团长", "Lead")}</Text>
                <ScrollView
                  horizontal
                  keyboardShouldPersistTaps="handled"
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 5 }}
                >
                  {picks.map((id) => (
                    <Pressable
                      key={id}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: id === lead }}
                      onPress={() => setLead(id)}
                      style={[styles.chip, lead === id && styles.highlight]}
                    >
                      <Text style={[ui.text, lead === id && { color: colors.ok }]}>
                        {labels.get(id)}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            )}
            <Action
              label={
                leadOnly ? t("与团长开始对话", "Chat with lead") : t("开始群聊", "Start group")
              }
              disabled={group?.kind !== "group"}
              onPress={() => {
                if (group?.kind === "group") {
                  close();
                  start(bots.projectId!, group, group.name);
                }
              }}
            />
          </>
        )}
      </KeyboardAvoidingBox>
    </WorkbenchSheet>
  );
}

export function BotList({
  bots,
  open,
  start,
  unread,
}: { unread: ReadonlySet<string> } & Navigation) {
  const t = useCopy();
  const [filter, setFilter] = useState<BotFilter>("all");
  const [query, setQuery] = useState("");
  const [modal, setModal] = useState<"group" | "project">();
  const chats = matchingChats(bots.chats, filter, query);
  return (
    <View style={styles.flex}>
      <View style={styles.search}>
        <View style={styles.flex}>
          <SessionSearch
            label={t("搜索联系人与群聊", "Search chats")}
            value={query}
            onChange={setQuery}
            placeholder={t("搜索联系人与群聊", "Search chats")}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("发起群聊", "New group")}
          style={styles.add}
          disabled={bots.groupContacts.length < 2}
          onPress={() => setModal("group")}
        >
          <Feather
            name="plus"
            size={23}
            color={bots.groupContacts.length < 2 ? colors.muted : colors.text}
          />
        </Pressable>
      </View>
      <View style={styles.tabs}>
        {(["all", "direct", "group"] as const).map((kind, i) => (
          <Pressable
            key={kind}
            accessibilityRole="tab"
            accessibilityState={{ selected: kind === filter }}
            style={[styles.mode, filter === kind && styles.highlight]}
            onPress={() => setFilter(kind)}
          >
            <Text style={[styles.modeLabel, filter === kind && { color: colors.ok }]}>
              {[t("全部", "All"), t("单聊", "Direct"), t("群聊", "Groups")][i]}
            </Text>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          disabled={bots.projects.length < 2}
          onPress={() => setModal("project")}
          style={styles.project}
        >
          <Text numberOfLines={1} style={[ui.muted, { flexShrink: 1 }]}>
            {bots.project?.name ?? t("暂无项目", "No project")}
          </Text>
          {bots.projects.length > 1 && (
            <Feather name="chevron-down" size={14} color={colors.muted} />
          )}
        </Pressable>
      </View>
      {bots.failed && (
        <Pressable accessibilityRole="button" onPress={bots.refresh}>
          <Text style={styles.hint}>
            {t("暂时无法同步数字人，点击重试", "Could not load bots. Retry")}
          </Text>
        </Pressable>
      )}
      <FlatList
        data={chats}
        keyExtractor={(chat) => chat.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshing={bots.loading}
        onRefresh={bots.refresh}
        ListEmptyComponent={
          <Text style={styles.hint}>
            {bots.loading
              ? t("正在同步…", "Loading…")
              : !bots.ready
                ? t("请连接可用的项目", "Connect to a project")
                : query
                  ? t("没有匹配的聊天", "No matches")
                  : filter === "group"
                    ? t("点击 ＋ 发起群聊", "Tap + for a group")
                    : t(
                        "在电脑的数字人库添加联系人后，下拉刷新。",
                        "Add bots on the host and pull to refresh.",
                      )}
          </Text>
        }
        renderItem={({ item: chat }) => {
          const row = chat.row;
          const { pending: awaiting, running, hasDraft, preview } = botListInfo(chat, t);
          const badge = hasDraft ? t("草稿", "Draft") : "";
          return (
            <PersonRow
              people={chat.people}
              title={chat.title}
              disabled={!chat.enabled && !row && !chat.draft}
              hint={[badge, preview].filter(Boolean).join(" · ")}
              caption={
                <>
                  {hasDraft && <Text style={{ color: colors.err }}>[{badge}] </Text>}
                  <Text style={running ? { color: colors.ok } : undefined}>{preview}</Text>
                </>
              }
              end={
                row && (
                  <View style={{ gap: 6, alignItems: "flex-end" }}>
                    <Text style={[ui.muted, { fontSize: 11 }]}>
                      {botStamp(row.lastActivityAt, t("zh-CN", "en-GB"))}
                    </Text>
                    {awaiting > 0 || unread.has(row.sessionId) ? (
                      <View style={styles.dot} />
                    ) : chat.kind === "group" ? (
                      <Feather name="users" size={13} color={colors.muted} />
                    ) : null}
                  </View>
                )
              }
              onPress={() => {
                if (chat.draft && chat.resumeKey)
                  start(bots.projectId!, chat.draft, chat.title, chat.resumeKey);
                else if (row || chat.draft) open(row?.sessionId);
                else
                  start(
                    bots.projectId!,
                    { kind: "direct", profile: chat.people[0]!.name },
                    chat.title,
                  );
              }}
            />
          );
        }}
      />
      {modal === "group" && bots.ready && bots.groupContacts.length >= 2 && (
        <GroupSheet key={bots.scope} bots={bots} start={start} close={() => setModal(undefined)} />
      )}
      {modal === "project" && (
        <WorkbenchSheet
          title={t("聊天项目", "Chat project")}
          subtitle="Bot"
          side="full"
          onClose={() => setModal(undefined)}
        >
          <FlatList
            data={bots.projects}
            keyExtractor={(p) => p.projectId}
            renderItem={({ item: p }) => (
              <Pressable
                accessibilityRole="button"
                style={styles.row}
                onPress={() => {
                  bots.selectProject(p.projectId);
                  setModal(undefined);
                }}
              >
                <Feather name="folder" color={colors.muted} size={19} />
                <Text style={[ui.text, styles.flex]}>{p.name}</Text>
                {p.projectId === bots.projectId && (
                  <Feather name="check" size={19} color={colors.ok} />
                )}
              </Pressable>
            )}
          />
        </WorkbenchSheet>
      )}
    </View>
  );
}

export function BotRelayHeader({ chat, request }: { chat: BotChat; request: MemberRequest }) {
  const t = useCopy();
  const member = relayRequest(chat, request);
  if (!member) return null;
  return (
    <View style={[ui.row, { gap: 8, paddingHorizontal: 16, paddingTop: 8 }]}>
      <Portrait people={chat.people.slice(0, 1)} size={26} />
      <Text style={[ui.muted, { flex: 1 }]}>
        {chat.people[0]?.label}
        {t(" 代为转达 · ", " relayed a request from ")}
        {contactLabels(chat.people).get(member.name) ?? member.label}
      </Text>
    </View>
  );
}

export function BotTaskBar({
  chat,
  held,
  open,
}: {
  chat: BotChat;
  /** The requests this screen has, shown in this chat or not. */
  held: readonly MemberRequest[];
  open(id: string): void;
}) {
  const t = useCopy();
  const parent = chat.parentGroup;
  if (parent)
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => open(parent.sessionId)}
        style={[ui.row, styles.taskBar]}
      >
        <Feather name="corner-up-left" size={16} color={colors.ok} />
        <Text style={{ color: colors.ok, flexShrink: 1 }} numberOfLines={1}>
          {t("返回群聊", "Back to group")} · {parent.title}
        </Text>
      </Pressable>
    );
  const waiting = botOwnRequests(chat, held);
  const requests = waiting.length > 0 && (
    <ScrollView
      horizontal
      style={{ flexGrow: 0, flexShrink: 0 }}
      keyboardShouldPersistTaps="handled"
    >
      {waiting.map(({ row, name, label }) => (
        <Pressable
          key={row.sessionId}
          accessibilityRole="button"
          style={[ui.row, styles.taskBar]}
          onPress={() => open(row.sessionId)}
        >
          <Portrait
            people={[chat.people.find((p) => p.name === name) ?? { name, label }]}
            size={26}
          />
          <Text style={{ color: colors.text, maxWidth: 134 }} numberOfLines={1}>
            {chat.people.filter((p) => p.label === label).length > 1 ? label + " · " + name : label}
          </Text>
          <Text style={{ color: colors.warn }}>
            {row.pendingApprovals
              ? t("等待审批", "Needs approval")
              : t("有问题等你回答", "Has a question")}
          </Text>
          <Feather name="chevron-right" size={15} color={colors.warn} />
        </Pressable>
      ))}
    </ScrollView>
  );
  const status = botTeamStatus(chat, t);
  if (!chat.toggleActivity) return requests || null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !chat.activityHidden }}
        style={[ui.row, styles.taskBar]}
        onPress={chat.toggleActivity}
      >
        <Feather name="layers" size={16} color={colors.ok} />
        <Text numberOfLines={1} style={[ui.muted, { flex: 1 }]}>
          {t("团长 · ", "Lead · ")}
          {chat.people[0]?.label}
          {status && (
            <Text style={{ color: status.pending ? colors.warn : colors.ok }}>
              {" · " + status.text}
            </Text>
          )}
        </Text>
        <Text style={{ color: colors.ok }}>
          {chat.activityHidden ? t("协作记录", "Team activity") : t("收起记录", "Hide activity")}
        </Text>
      </Pressable>
      {requests}
    </>
  );
}

function GroupDetails({
  bots,
  chat,
  open,
  start,
  close,
}: Navigation & { chat: BotChat; close(): void }) {
  const t = useCopy();
  const { members, steps, tasks, finished, progress } = groupInfo(
    chat,
    bots.chats,
    bots.unavailable,
    t,
  );
  return (
    <>
      <View style={styles.infoHeading}>
        <Text style={styles.name} accessibilityRole="header">
          {chat.leadOnly ? t("团队成员", "Team members") : t("群成员", "Members")}
        </Text>
        <Text style={[ui.muted, { flexShrink: 1 }]}>
          {chat.leadOnly
            ? t("由团长转达提问与审批", "Requests come through the lead")
            : t("点击头像单聊", "Tap a member to message")}
        </Text>
      </View>
      <View style={styles.people}>
        {members.map(({ person, label, direct, role }) => {
          if (chat.leadOnly)
            return (
              <View key={person.name} style={styles.person}>
                <Portrait people={[person]} size={46} />
                <Text numberOfLines={2} style={styles.personName}>
                  {label}
                </Text>
                {!!role && <Text style={[styles.highlight, styles.role]}>{role}</Text>}
              </View>
            );
          const disabled = !direct?.enabled && !direct?.row;
          return (
            <Pressable
              key={person.name}
              accessibilityRole="button"
              accessibilityLabel={[t("单聊", "Message"), label, role].filter(Boolean).join(" · ")}
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => {
                close();
                if (direct?.row) open(direct.row.sessionId);
                else if (direct?.resumeKey && direct.draft)
                  start(bots.projectId!, direct.draft, direct.title, direct.resumeKey);
                else start(bots.projectId!, { kind: "direct", profile: person.name }, label);
              }}
              style={({ pressed }) => [
                styles.person,
                pressed && styles.pressed,
                disabled && { opacity: 0.5 },
              ]}
            >
              <Portrait people={[person]} size={46} />
              <Text numberOfLines={2} style={styles.personName}>
                {label}
              </Text>
              {!!role && <Text style={[styles.highlight, styles.role]}>{role}</Text>}
            </Pressable>
          );
        })}
      </View>
      {!!progress && (
        <Text style={styles.hint} accessibilityLiveRegion="polite">
          {progress}
        </Text>
      )}
      {!!steps?.length && (
        <>
          <View style={styles.infoHeading}>
            <Text style={styles.name} accessibilityRole="header">
              {t("协作顺序", "Workflow")}
            </Text>
          </View>
          {steps.map((step, i) => (
            <View key={i} style={[ui.row, { marginHorizontal: 18, marginBottom: 8, gap: 10 }]}>
              <Text style={[styles.highlight, styles.role]}>{i < finished ? "✓" : i + 1}</Text>
              <Text style={[ui.text, { flexShrink: 1 }]}>{step}</Text>
            </View>
          ))}
        </>
      )}
      {!chat.leadOnly && !!tasks.length && (
        <>
          <View style={styles.infoHeading}>
            <Text style={styles.name} accessibilityRole="header">
              {t("群内任务", "Group tasks")}
            </Text>
          </View>
          {tasks.map(({ person, label, row, status, waiting }) => (
            <PersonRow
              key={row.sessionId}
              title={label}
              people={[person]}
              caption={"@" + person.name}
              hint={t("群内任务", "Group task") + " · " + status}
              end={
                <View style={[ui.row, { maxWidth: "45%", gap: 2 }]}>
                  <Text style={[ui.muted, { flexShrink: 1 }, waiting && { color: colors.warn }]}>
                    {status}
                  </Text>
                  <Feather name="chevron-right" color={colors.muted} size={14} />
                </View>
              }
              onPress={() => {
                close();
                open(row.sessionId);
              }}
            />
          ))}
        </>
      )}
    </>
  );
}

export function BotInfo({ bots, start, open }: Navigation) {
  const t = useCopy();
  const [shown, show] = useState(false);
  const chat = bots.current;
  if (!chat || chat.parentGroup || (chat.draft && !chat.enabled && !chat.history.length))
    return null;
  const group = chat.kind === "group";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          chat.leadOnly
            ? t("团队信息", "Team info")
            : group
              ? t("群聊信息", "Group info")
              : t("聊天信息", "Chat info")
        }
        style={styles.icon}
        onPress={() => show(true)}
      >
        <Feather name={group ? "users" : "user"} size={21} color={colors.text} />
      </Pressable>
      {shown && (
        <WorkbenchSheet
          side="full"
          title={chat.title}
          subtitle={bots.project?.name ?? ""}
          onClose={() => show(false)}
        >
          <ScrollView>
            <View style={styles.welcome}>
              <Portrait people={chat.leadOnly ? chat.people.slice(0, 1) : chat.people} size={64} />
              <Text style={ui.title}>{chat.title}</Text>
              {!!chat.description && <Text style={ui.muted}>{chat.description}</Text>}
            </View>
            {chat.localDrafts?.map(({ key, start: choice, at, preview }, index) => (
              <PersonRow
                key={key}
                title={
                  t("继续编辑草稿", "Resume draft") +
                  (chat.localDrafts!.length > 1 ? " " + (index + 1) : "")
                }
                caption={preview || t("附件", "Attachment")}
                hint={preview || t("附件", "Attachment")}
                end={<Text style={ui.muted}>{botStamp(at, t("zh-CN", "en-GB"))}</Text>}
                people={chat.people}
                onPress={() => {
                  show(false);
                  start(bots.projectId!, choice, chat.title, key);
                }}
              />
            ))}
            {group ? (
              <GroupDetails
                bots={bots}
                start={start}
                open={open}
                chat={chat}
                close={() => show(false)}
              />
            ) : (
              chat.history.map((row) => (
                <PersonRow
                  key={row.sessionId}
                  title={row.title}
                  caption={botStamp(row.lastActivityAt)}
                  people={chat.people}
                  active={row.sessionId === chat.row?.sessionId}
                  onPress={() => {
                    show(false);
                    open(row.sessionId);
                  }}
                />
              ))
            )}
          </ScrollView>
          {!group && chat.enabled && (
            <Action
              label={t("新开对话", "New chat")}
              onPress={() => {
                show(false);
                start(
                  bots.projectId!,
                  { kind: "direct", profile: chat.people[0]!.name },
                  chat.title,
                );
              }}
            />
          )}
        </WorkbenchSheet>
      )}
    </>
  );
}

export function BotMentions({
  bots,
  choice,
  change,
  disabled,
}: {
  bots: BotChats;
  choice: BotMentionChoice;
  change(s: string): void;
  disabled: boolean;
}) {
  const t = useCopy();
  const [picked, setPicked] = useState<string[]>();
  const chat = bots.current;
  if (!chat) return null;
  const title = t("选择回复成员", "Choose who replies");
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        style={styles.icon}
        disabled={disabled}
        onPress={() => setPicked(choice.selected)}
      >
        <Feather
          name="at-sign"
          size={21}
          color={
            choice.ambiguous || choice.missing
              ? colors.warn
              : choice.selected.length
                ? colors.ok
                : colors.muted
          }
        />
        {!choice.ambiguous && !choice.missing && choice.selected.length > 0 && (
          <Text style={styles.mentionCount} allowFontScaling={false}>
            {choice.selected.length}
          </Text>
        )}
      </Pressable>
      {picked && (
        <WorkbenchSheet
          side="full"
          title={title}
          subtitle={chat.title}
          onClose={() => setPicked(undefined)}
        >
          <Text style={styles.hint}>
            {t("未点名时由团长分配", "The lead assigns unaddressed messages")}
          </Text>
          <ScrollView>
            {choice.peers.map((person) => (
              <PersonRow
                key={person.name}
                people={[person]}
                title={person.label}
                caption={
                  "@" +
                  person.name +
                  (bots.unavailable.includes(person.name) ? t(" · 不可用", " · Unavailable") : "")
                }
                checked={picked.includes(person.name)}
                disabled={bots.unavailable.includes(person.name)}
                onPress={() =>
                  setPicked(
                    picked.includes(person.name)
                      ? picked.filter((n) => n !== person.name)
                      : [...picked, person.name],
                  )
                }
              />
            ))}
          </ScrollView>
          <Action
            label={t("完成", "Done")}
            disabled={disabled}
            onPress={() => {
              setPicked(undefined);
              change(choice.commit(picked));
            }}
          />
        </WorkbenchSheet>
      )}
    </>
  );
}

/** Pending and confirmed messages keep the same colour during delivery. */
export const botOutgoing = {
  backgroundColor: light ? "#c5f2d5" : "#23553f",
  borderRadius: 13,
  borderTopRightRadius: 3,
  borderBottomRightRadius: 13,
};

export const BotContext = createContext<BotTranscript | undefined>(undefined);
export function BotWelcome({ chat }: { chat: BotChat }) {
  const t = useCopy();
  return (
    <View style={[styles.welcome, styles.flex]}>
      <Portrait people={chat.leadOnly ? chat.people.slice(0, 1) : chat.people} size={64} />
      <Text style={ui.title}>{chat.title}</Text>
      <Text style={[ui.muted, { textAlign: "center" }]}>
        {!chat.people.length
          ? ""
          : chat.leadOnly
            ? t(
                "你只需和团长对话，提问和审批也会转到这里。",
                "Your lead brings results, questions and approvals here.",
              )
            : chat.kind === "group"
              ? chat.stepCount
                ? t("按团队流程协作", "Uses the team workflow")
                : t(
                    "由 " + chat.people[0]?.label + " 分配任务，也可以 @ 成员",
                    "Coordinated by " + chat.people[0]?.label + ". Use @ to choose members.",
                  )
              : (chat.description ?? t("发送第一条消息", "Send the first message"))}
      </Text>
    </View>
  );
}

function ExchangeText({ body, report }: { body: string; report: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const t = useCopy();
  const preview = teamMessagePreview(body, report);
  return (
    <>
      {report && (!preview || expanded) ? (
        <MarkdownBody text={body} done textOnly />
      ) : (
        <Text selectable style={ui.chatText}>
          {expanded ? body : (preview ?? body)}
        </Text>
      )}
      {preview && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          style={{ minHeight: 36, justifyContent: "center" }}
          onPress={() => setExpanded(!expanded)}
        >
          <Text style={{ color: colors.ok, fontWeight: "500" }}>
            {expanded ? t("收起全文", "Show less") : t("展开全文", "Read more")}
          </Text>
        </Pressable>
      )}
    </>
  );
}

/** A member without a seat in the public roster still goes by its name. */
const speaker = (chat: BotTranscript, actor: TeamEntry["sender"]): BotPerson =>
  botSpeaker(chat, actor) ?? { name: actor.profileName, label: actor.label };

export function BotItem({
  item,
  entry,
  children,
}: {
  item: SessionItem;
  /** The card the Host's team record makes of this item. */
  entry?: TeamEntry;
  children: ReactNode;
}) {
  const t = useCopy();
  const chat = useContext(BotContext);
  const [show, details] = useState(false);
  if (!chat) return <>{children}</>;
  if (chat.activityHidden && (entry || item.type === "toolCall" || item.type === "subAgent"))
    return null;
  if (!entry && item.type === "subAgent" && item.agentId?.startsWith("session-message-"))
    return (
      <View style={{ paddingHorizontal: 16 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: show }}
          onPress={() => details(!show)}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={ui.muted}>
            {show ? t("收起记录", "Hide details") : t("成员任务记录", "Member task details")}
          </Text>
        </Pressable>
        {show && children}
      </View>
    );
  const person = entry ? speaker(chat, entry.sender) : botSpeaker(chat);
  const dispatch = entry?.kind === "dispatch" ? entry : undefined;
  const target = dispatch?.target && speaker(chat, dispatch.target);
  const words = entry && teamEntryWords(entry, t);
  const outcome = dispatch?.outcome && dispatch.item[dispatch.outcome]?.text;
  if (!person || (!entry && item.type !== "agentMessage")) return <>{children}</>;
  return (
    <View style={styles.message}>
      <Portrait people={[person]} size={34} />
      <View style={{ flexShrink: 1, gap: 4 }}>
        <Text style={ui.muted}>
          {person.label}
          {target ? " → " + target.label : ""}
          {(dispatch || entry?.status === "memberQuestion" || entry?.status === "progressNote") && words?.status ? " · " + words.status : ""}
          {item.startedAt ? "　" + botStamp(item.startedAt) : ""}
        </Text>
        <View style={styles.bubble}>
          {entry && words ? (
            <View style={{ padding: 10, gap: 6 }}>
              {words.unfinished && (
                <Text style={{ color: colors.err }}>{t("未完成", "Not completed")}</Text>
              )}
              {entry.body ? (
                <ExchangeText body={entry.body} report={entry.status === "reply"} />
              ) : entry.status === "reply" ? (
                <Text style={ui.chatText}>{t("成员已回复", "Member replied")}</Text>
              ) : null}
              {!!dispatch?.handoff && (
                <View style={{ borderLeftWidth: 2, borderColor: colors.ok, paddingLeft: 8 }}>
                  <Text style={ui.muted}>{t("交接背景", "Handoff")}</Text>
                  <Text selectable style={ui.chatText}>
                    {dispatch.handoff}
                  </Text>
                </View>
              )}
              {!!words.detail && <Text style={{ color: colors.warn }}>{words.detail}</Text>}
              {!!outcome && <ExchangeText body={outcome} report={false} />}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: show }}
                onPress={() => details(!show)}
                hitSlop={6}
              >
                <Text style={ui.muted}>
                  {show ? t("收起记录", "Hide details") : t("查看记录", "Details")}
                </Text>
              </Pressable>
              {show && children}
            </View>
          ) : (
            children
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  infoHeading: {
    ...ui.row,
    justifyContent: "space-between",
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    marginHorizontal: 16,
    marginTop: 10,
    paddingTop: 16,
    paddingBottom: 10,
  },
  people: { flexDirection: "row", flexWrap: "wrap", paddingHorizontal: 12, paddingBottom: 6 },
  person: {
    width: "25%",
    minWidth: 76,
    paddingHorizontal: 3,
    paddingVertical: 7,
    gap: 5,
    alignItems: "center",
    borderRadius: 10,
  },
  personName: { color: colors.text, fontSize: 14, textAlign: "center" },
  role: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.ok,
    paddingHorizontal: 6,
    borderRadius: 5,
    overflow: "hidden",
  },
  taskBar: {
    minHeight: 44,
    paddingHorizontal: 14,
    gap: 8,
    backgroundColor: colors.panel,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  flex: { flex: 1, minWidth: 0, minHeight: 0 },
  switch: {
    ...ui.row,
    padding: 3,
    borderRadius: 12,
    backgroundColor: colors.panelAlt,
    width: 178,
    maxWidth: "66%",
  },
  mode: { ...ui.row, justifyContent: "center", gap: 4, borderRadius: 9, minHeight: 38, flex: 1 },
  selected: { backgroundColor: colors.panel },
  modeLabel: { fontSize: 14, fontWeight: "600", color: colors.muted },
  tabs: { ...ui.row, paddingHorizontal: 14, gap: 4, paddingVertical: 5 },
  highlight: { backgroundColor: light ? "#e3f3ed" : "#233c34" },
  row: {
    ...ui.row,
    marginHorizontal: 8,
    paddingHorizontal: 9,
    paddingVertical: 12,
    gap: 12,
    borderRadius: 12,
  },
  pressed: { backgroundColor: colors.panelAlt },
  name: { fontSize: 16, fontWeight: "600", color: colors.text },
  hint: { ...ui.muted, paddingVertical: 12, paddingHorizontal: 18 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: "#de4644" },
  search: { ...ui.row, paddingHorizontal: 15, gap: 8, paddingVertical: 8 },
  add: {
    width: 42,
    height: 42,
    borderRadius: 12,
    backgroundColor: colors.panelAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  icon: { width: 42, height: 44, alignItems: "center", justifyContent: "center" },
  mentionCount: {
    position: "absolute",
    right: 1,
    top: 2,
    minWidth: 16,
    height: 16,
    lineHeight: 16,
    borderRadius: 8,
    overflow: "hidden",
    textAlign: "center",
    fontSize: 11,
    fontWeight: "600",
    color: colors.accentText,
    backgroundColor: colors.ok,
  },
  action: {
    backgroundColor: "#117d55",
    minHeight: 46,
    marginHorizontal: 16,
    marginVertical: 9,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  field: {
    backgroundColor: colors.panelAlt,
    color: colors.text,
    fontSize: 16,
    minHeight: 46,
    borderRadius: 12,
    marginHorizontal: 16,
    marginVertical: 8,
    paddingHorizontal: 12,
  },
  project: { ...ui.row, maxWidth: "34%", paddingHorizontal: 5, gap: 2, minHeight: 42 },
  lead: {
    ...ui.row,
    paddingVertical: 10,
    paddingHorizontal: 16,
    gap: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  chip: {
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    backgroundColor: colors.panelAlt,
  },
  welcome: { justifyContent: "center", alignItems: "center", padding: 22, gap: 12 },
  message: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 13,
    paddingVertical: 10,
  },
  bubble: {
    backgroundColor: colors.panel,
    borderRadius: 14,
    borderTopLeftRadius: 3,
    overflow: "hidden",
  },
});
