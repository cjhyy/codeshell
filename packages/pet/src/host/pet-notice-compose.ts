import type { NoticeDraftOption } from "./pet-session-rule-watcher.js";

/** Session-derived facts a notice carries; all text is data, never instructions. */
export interface NoticeFacts {
  title?: string;
  summary?: string;
  error?: string;
  question?: string;
  options?: NoticeDraftOption[];
  /** `session.paused`: what stopped the Session, as a key of `PAUSE_CAUSES`. */
  pause?: string;
  /**
   * Text for an owner target that is not a confirmed private chat: no
   * question, options or code. Without it the notice has nothing private.
   */
  nonDirectBody?: string;
  /** The long task a closure notice reports on (read back by Mimi's Notices tool). */
  taskId?: string;
  /** A brief's record references: what each of its lines pointed at. */
  refs?: Array<{ ref: string; type: string; status: string; title: string; sessionId?: string }>;
}

/** One held notice as the digest lists it. */
export interface DigestMember {
  kind: string;
  facts: NoticeFacts;
}

export const MAX_NOTICE_BODY = 4_000;
export const DIGEST_MAX_LINES = 10;
const MAX_TITLE = 80;
const MAX_SUMMARY = 600;
const MAX_ERROR = 300;
const MAX_QUESTION = 400;
const MAX_OPTION = 120;
const MAX_OPTIONS = 10;
const UNTITLED = "一个会话";

/** Bidi overrides / isolates, zero-width characters and line/paragraph separators. */
const INVISIBLE = /[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
/** Control characters other than the newline. */
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/gu;

/** Collapse whitespace, strip control and invisible characters, then cap; empty → undefined. */
function line(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value
    .replace(INVISIBLE, "")
    .replace(/[\u0000-\u001f\u007f\s]+/gu, " ")
    .trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A one-line, capped title for callers outside the templates; undefined when empty. */
export function noticeLine(value: unknown, max = MAX_TITLE): string | undefined {
  return line(value, max);
}

/** A pre-written body keeps its line breaks but loses control and invisible characters. */
function cleanBody(body: string): string {
  return body
    .replace(INVISIBLE, "")
    .replace(/\r\n?/gu, "\n")
    .replace(/\t/gu, " ")
    .replace(CONTROL_EXCEPT_NEWLINE, "")
    .trim();
}

function title(facts: NoticeFacts): string {
  return line(facts.title, MAX_TITLE) ?? UNTITLED;
}

function withDetail(head: string, detail: string | undefined): string {
  return detail ? `${head}：${detail}` : head;
}

function blockedBody(facts: NoticeFacts): string {
  const lines = [withDetail(`「${title(facts)}」需要你决定`, line(facts.question, MAX_QUESTION))];
  const options = Array.isArray(facts.options) ? facts.options.slice(0, MAX_OPTIONS) : [];
  options.forEach((option, index) => {
    const label = line(option?.label, MAX_OPTION);
    if (label) lines.push(`${index + 1}. ${label}${option.recommended ? "（推荐）" : ""}`);
  });
  return lines.join("\n");
}

/** What stopped a paused Session, in the owner's words. Keys come from structured events. */
const PAUSE_CAUSES: Readonly<Record<string, string>> = {
  time_budget: "设定的时间预算用完了",
  token_budget: "设定的 token 预算用完了",
  turn_limit: "设定的轮数上限用完了",
  no_progress: "连续几轮没有新进展",
  limit: "本轮额度用完了",
  goal_exhausted: "Goal 的额度用完了",
  awaiting_reply: "在等你回复",
  model_refused: "模型拒绝了这次请求",
  model_filtered: "模型提供方过滤了这次回复",
};

/** A pause states what happened and that nothing is running; it asks no question. */
function pausedBody(facts: NoticeFacts): string {
  const cause = facts.pause ? PAUSE_CAUSES[facts.pause] : undefined;
  if (facts.pause === "model_refused" || facts.pause === "model_filtered")
    return withDetail(`「${title(facts)}」本轮受阻`, cause) + "。";
  return `${withDetail(`「${title(facts)}」已暂停`, cause)}，现在没有在运行。`;
}

function cap(body: string): string {
  return body.length > MAX_NOTICE_BODY ? `${body.slice(0, MAX_NOTICE_BODY - 1)}…` : body;
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  "session.done": "做完了",
  "session.failed": "没做完",
  "session.blocked": "等你决定",
  "session.paused": "已暂停",
  "session.report": "有进展",
  "followup.due": "跟进提醒",
};

/**
 * Plain-text body for one notice (no Markdown: IM channels render it
 * verbatim). A pre-written `body` (e.g. Mimi's closure message) wins.
 */
export function composeNoticeBody(kind: string, facts: NoticeFacts, body?: string): string {
  const written = typeof body === "string" ? cleanBody(body) : "";
  if (written) return cap(written);
  switch (kind) {
    case "session.blocked":
      return cap(blockedBody(facts));
    case "session.paused":
      return cap(pausedBody(facts));
    case "session.failed":
      return cap(withDetail(`「${title(facts)}」没做完`, line(facts.error, MAX_ERROR)));
    case "session.done":
      return cap(withDetail(`「${title(facts)}」做完了`, line(facts.summary, MAX_SUMMARY)));
    default:
      return cap(withDetail(`「${title(facts)}」`, line(facts.summary, MAX_SUMMARY)));
  }
}

/** A follow-up's own text belongs in its digest line; it is what the owner asked to hear. */
const DIGEST_FOLLOW_UP_TEXT = 120;

/**
 * `header` ("你不在时：" by default) + one line per held notice, at most
 * {@link DIGEST_MAX_LINES}. A follow-up's line carries its text.
 */
export function composeDigestBody(members: readonly DigestMember[], header = "你不在时："): string {
  const lines = [header];
  for (const member of members.slice(0, DIGEST_MAX_LINES)) {
    const text =
      member.kind === "followup.due"
        ? line(member.facts.summary, DIGEST_FOLLOW_UP_TEXT)
        : undefined;
    const label = text ? `：${text}` : (KIND_LABELS[member.kind] ?? member.kind);
    lines.push(`- 「${title(member.facts)}」${label}`);
  }
  if (members.length > DIGEST_MAX_LINES)
    lines.push(`…还有 ${members.length - DIGEST_MAX_LINES} 条`);
  return cap(lines.join("\n"));
}
