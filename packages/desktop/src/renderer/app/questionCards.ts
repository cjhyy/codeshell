import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { ApprovalResolvedEnvelope } from "../../preload/types";
import { approvalIdentity, approvalIdentityParts } from "../approvals/approvalRecords";
import type { TFunction } from "../i18n/I18nProvider";
import { findAskUserOrigin } from "../streamRouting";
import type { AskUserMessage, AskUserOption, Message } from "../types";

/** A live question from the approval channel, projected as a card into one bucket. */
export interface QuestionProjection {
  type: "ask_user";
  bucket: string;
  requestId: string;
  toolCallId?: string;
  engineSessionId?: string;
  source?: "external-runtime";
  /** Asked by a run that carries out an assignment of this team's lead. */
  assignment?: { teamId: string };
  expiresAt?: number;
  question: string;
  header?: string;
  options?: AskUserOption[];
  multiSelect: boolean;
  optionsOnly?: boolean;
  maxAnswerLength?: number;
  asynchronous?: boolean;
  keepWaitable?: boolean;
  skippable?: boolean;
}
export interface QuestionAnswered {
  type: "ask_user_answered";
  bucket: string;
  requestId: string;
  answer: string;
}
/** Where question cards are shown: the local cards of each chat bucket. */
export type QuestionHolders = Record<string, { messages: readonly Message[] }>;
export type QuestionDispatch = (action: QuestionProjection | QuestionAnswered) => void;

/**
 * Live question state of the approval channel, kept apart from the cards.
 * Every map is keyed by request identity (`approvalKey`): two sessions may
 * reuse one request id.
 */
export interface QuestionsState {
  ready: boolean;
  pending: Map<string, QuestionProjection>;
  resolved: Map<string, ApprovalResolvedEnvelope>;
  projectedInto: Map<string, QuestionHolders>;
}

/**
 * The question card for one session's request. Another session may reuse the
 * request id, so a card is matched by its session; a card that names no
 * session (older transcripts) is matched only when it is the one candidate.
 * `bucket` is where the request was routed, checked first.
 */
export function questionOrigin(
  transcripts: Parameters<typeof findAskUserOrigin>[0],
  sessionId: string | undefined,
  requestId: string,
  bucket?: string,
): ReturnType<typeof findAskUserOrigin> {
  const origins: NonNullable<ReturnType<typeof findAskUserOrigin>>[] = [];
  for (const [candidate, transcript] of Object.entries(transcripts)) {
    const origin = findAskUserOrigin({ [candidate]: transcript }, requestId);
    if (!origin) continue;
    if (
      candidate === bucket &&
      (!sessionId || !origin.engineSessionId || origin.engineSessionId === sessionId)
    )
      return origin;
    origins.push(origin);
  }
  if (sessionId) {
    const own = origins.find((origin) => origin.engineSessionId === sessionId);
    if (own) return own;
  }
  const unnamed = sessionId
    ? origins.filter((origin) => origin.engineSessionId === undefined)
    : origins;
  return unnamed.length === 1 ? unnamed[0] : undefined;
}

/**
 * A card store can be replaced after the authoritative pending snapshot.
 * Recreate pending cards by request identity, and retire cards that another
 * device resolved. Never infer actionable authority from a card.
 * Returns the earliest pending deadline (Infinity when none).
 */
export function reconcileQuestionCards(
  questions: QuestionsState,
  map: QuestionHolders,
  retired: WeakSet<AskUserMessage>,
  dispatch: QuestionDispatch,
  t: TFunction,
): number {
  let nextDeadline = Infinity;
  for (const [key, projection] of questions.pending) {
    if (projection.expiresAt !== undefined) {
      if (projection.expiresAt <= Date.now()) {
        questions.pending.delete(key);
        questions.projectedInto.delete(key);
        questions.resolved.set(key, approvalIdentityParts(key));
        continue;
      }
      nextDeadline = Math.min(nextDeadline, projection.expiresAt);
    }
    if (
      questionOrigin(map, projection.engineSessionId, projection.requestId) ||
      questions.projectedInto.get(key) === map
    )
      continue;
    questions.projectedInto.set(key, map);
    dispatch(projection);
  }
  // A card that names no session (older transcripts) takes the resolution
  // of its id only when one session's request with that id was resolved.
  const onlyResolution = (requestId: string) => {
    const matches = [...questions.resolved].filter(
      ([key]) => approvalIdentityParts(key).requestId === requestId,
    );
    return matches.length === 1 ? matches[0]![1] : undefined;
  };
  // A card that names no session (older transcripts) is still live while
  // that id is pending in any session.
  const pendingIds = new Set(
    [...questions.pending.keys()].map((key) => approvalIdentityParts(key).requestId),
  );
  for (const [bucket, transcript] of Object.entries(map)) {
    for (const message of transcript.messages) {
      if (
        message.kind !== "ask_user" ||
        message.answer !== undefined ||
        (message.engineSessionId
          ? questions.pending.has(approvalIdentity(message.engineSessionId, message.requestId))
          : pendingIds.has(message.requestId)) ||
        retired.has(message)
      )
        continue;
      const resolution =
        questions.resolved.get(approvalIdentity(message.engineSessionId, message.requestId)) ??
        questions.resolved.get(approvalIdentity(undefined, message.requestId)) ??
        (message.engineSessionId ? undefined : onlyResolution(message.requestId));
      retired.add(message);
      dispatch({
        type: "ask_user_answered",
        bucket,
        requestId: message.requestId,
        answer:
          resolution?.answer ??
          t(
            resolution &&
              (resolution.status === "expired" ||
                (resolution.status === undefined && resolution.approved !== false))
              ? "msg.ask.timedOut"
              : "msg.ask.cancelled",
          ),
      });
    }
  }
  return nextDeadline;
}

/** A question still waiting for a person, as the "needs you" page lists it. */
export interface PendingQuestion {
  /** Request identity (`approvalKey`). */
  key: string;
  requestId: string;
  /** The engine session that asked; absent for older prompts. */
  sessionId?: string;
  /** Where its card is shown. */
  bucket: string;
  question: string;
  header?: string;
  expiresAt?: number;
  source?: "external-runtime";
  /** Asked by a run that carries out an assignment of this team's lead. */
  assignment?: { teamId: string };
}

/**
 * The live questions: pending in the Host's authoritative projection, not
 * past their deadline, and not already answered on their own card. Nothing
 * here is inferred from cached transcript cards.
 */
export function livePendingQuestions(
  questions: QuestionsState,
  map: QuestionHolders,
  now: number,
): PendingQuestion[] {
  const live: PendingQuestion[] = [];
  for (const [key, projection] of questions.pending) {
    if (projection.expiresAt !== undefined && projection.expiresAt <= now) continue;
    const card = questionOrigin(
      map,
      projection.engineSessionId,
      projection.requestId,
      projection.bucket,
    );
    if (card?.answer !== undefined) continue;
    live.push({
      key,
      requestId: projection.requestId,
      ...(projection.engineSessionId ? { sessionId: projection.engineSessionId } : {}),
      bucket: projection.bucket,
      question: projection.question,
      ...(projection.header ? { header: projection.header } : {}),
      ...(projection.expiresAt !== undefined ? { expiresAt: projection.expiresAt } : {}),
      ...(projection.source ? { source: projection.source } : {}),
      ...(projection.assignment ? { assignment: projection.assignment } : {}),
    });
  }
  return live;
}

export function samePendingQuestions(
  a: readonly PendingQuestion[],
  b: readonly PendingQuestion[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (row, index) =>
        row.key === b[index]!.key &&
        row.bucket === b[index]!.bucket &&
        row.question === b[index]!.question &&
        row.header === b[index]!.header &&
        row.assignment?.teamId === b[index]!.assignment?.teamId &&
        row.expiresAt === b[index]!.expiresAt,
    )
  );
}

/**
 * One pass after each render. Once the authoritative pending snapshot is
 * read, recreate
 * pending cards and retire resolved ones (reconcileQuestionCards). Then
 * publish the live questions when they changed. Returns the next deadline.
 */
export function syncQuestionCards(input: {
  questions: QuestionsState;
  map: QuestionHolders;
  retired: WeakSet<AskUserMessage>;
  dispatch: QuestionDispatch;
  t: TFunction;
  published: MutableRefObject<PendingQuestion[]>;
  publish?: Dispatch<SetStateAction<PendingQuestion[]>>;
}): number {
  const { questions, map } = input;
  let nextDeadline = questions.ready
    ? reconcileQuestionCards(questions, map, input.retired, input.dispatch, input.t)
    : Infinity;
  const live = livePendingQuestions(questions, map, Date.now());
  if (!samePendingQuestions(input.published.current, live)) {
    input.published.current = live;
    input.publish?.(live);
  }
  for (const row of live)
    if (row.expiresAt !== undefined) nextDeadline = Math.min(nextDeadline, row.expiresAt);
  return nextDeadline;
}
