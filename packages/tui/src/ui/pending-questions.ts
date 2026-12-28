import type { LocalSession } from "@cjhyy/code-shell-session-client";

import type { ApprovalRequest, ApprovalResult } from "@cjhyy/code-shell-core/internal";

export interface PendingQuestion {
  requestId: string;
  sessionId?: string;
  question: string;
  /** Tool prompts share the blocking queue so two dialogs never own the same keys. */
  permission?: ApprovalRequest;
  header?: string;
  options?: { label: string; description: string; recommended?: boolean }[];
  multiSelect?: boolean;
  asynchronous?: boolean;
  /** Host deadline; a model question auto-resolves then unless kept open. */
  expiresAt?: number;
  /** The deadline can be dropped (any key keeps waiting). */
  keepWaitable?: boolean;
  /** A model question: Esc skips it and the model continues. */
  skippable?: boolean;
  draft?: QuestionDraft;
  submitting?: boolean;
}

export interface QuestionDraft {
  phase: "pick" | "review";
  cursor: number;
  selected: number[];
  inputValue: string;
  reviewCursor: number;
}

export interface PendingQuestionsState {
  questions: PendingQuestion[];
  activeRequestId: string | null;
}

export const INITIAL_PENDING_QUESTIONS: PendingQuestionsState = {
  questions: [],
  activeRequestId: null,
};

type Action =
  | { type: "receive"; question: PendingQuestion }
  | { type: "open_next" }
  | { type: "defer"; requestId: string }
  | { type: "draft"; requestId: string; draft: QuestionDraft }
  | { type: "submitting"; requestId: string; submitting: boolean }
  | { type: "resolve"; requestId: string; sessionId?: string };

export function activeQuestion(state: PendingQuestionsState): PendingQuestion | null {
  const required = state.questions.find((item) => !item.asynchronous);
  const open = state.questions.find((item) => item.requestId === state.activeRequestId);
  // A required question may interrupt a deferred answer. A tool authorization
  // must never receive keys intended for an already active question.
  if (required?.permission && open) return open;
  return required ?? open ?? null;
}

export function reducePendingQuestions(
  state: PendingQuestionsState,
  action: Action,
): PendingQuestionsState {
  switch (action.type) {
    case "receive": {
      const existing = state.questions.find(
        (question) =>
          question.requestId === action.question.requestId &&
          question.sessionId === action.question.sessionId,
      );
      if (!existing) return { ...state, questions: [...state.questions, action.question] };
      // Republished without a deadline (someone chose to keep waiting).
      const { expiresAt, keepWaitable } = action.question;
      if (existing.expiresAt === expiresAt && existing.keepWaitable === keepWaitable) return state;
      return {
        ...state,
        questions: state.questions.map((question) =>
          question === existing ? { ...question, expiresAt, keepWaitable } : question,
        ),
      };
    }
    case "open_next":
      return {
        ...state,
        activeRequestId:
          state.questions.find((question) => question.asynchronous)?.requestId ?? null,
      };
    case "defer": {
      const question = state.questions.find((item) => item.requestId === action.requestId);
      if (!question?.asynchronous || question.submitting) return state;
      return {
        questions: [...state.questions.filter((item) => item !== question), question],
        activeRequestId: null,
      };
    }
    case "draft":
      return {
        ...state,
        questions: state.questions.map((question) =>
          question.requestId === action.requestId
            ? { ...question, draft: { ...action.draft, selected: [...action.draft.selected] } }
            : question,
        ),
      };
    case "submitting":
      return {
        ...state,
        questions: state.questions.map((question) =>
          question.requestId === action.requestId
            ? { ...question, submitting: action.submitting }
            : question,
        ),
      };
    case "resolve": {
      const questions = state.questions.filter(
        (question) =>
          question.requestId !== action.requestId ||
          (action.sessionId !== undefined && question.sessionId !== action.sessionId),
      );
      return {
        questions,
        activeRequestId: questions.some((question) => question.requestId === state.activeRequestId)
          ? state.activeRequestId
          : null,
      };
    }
  }
}

/** Answer the originating task even if the user switched sessions meanwhile. */
export function answerPendingQuestion(
  client: Pick<LocalSession, "approve">,
  question: PendingQuestion,
  decision: ApprovalResult,
): Promise<void> {
  return question.sessionId
    ? client.approve(question.sessionId, question.requestId, decision)
    : client.approve(question.requestId, decision);
}
