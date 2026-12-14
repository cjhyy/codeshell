import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";

type StateEvent = Extract<MobileServerEvent, { type: "goal.consent.state" }>;
type Reply = Extract<MobileClientEvent, { type: "goal.consent.reply" }>;

export function useRemoteGoalConsent(options: {
  enabled: boolean;
  selection(): string | undefined;
  send(event: Reply): boolean;
  writable(): boolean;
}) {
  const current = useRef(options);
  current.current = options;
  const supported = useRef(false);
  const selected = useRef<{ sessionId: string; selectionId: string } | undefined>(undefined);
  const sequence = useRef(0);
  const question = useRef<StateEvent | undefined>(undefined);
  const submitting = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [state, setState] = useState<StateEvent>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const finish = useCallback((error = false) => {
    clearTimeout(timeout.current);
    submitting.current = false;
    setBusy(false);
    setFailed(error);
  }, []);
  const reset = useCallback(() => {
    selected.current = undefined;
    question.current = undefined;
    setState(undefined);
    finish();
  }, [finish]);
  useEffect(() => () => clearTimeout(timeout.current), []);

  const select = useCallback(
    (event: Extract<MobileClientEvent, { type: "session.select" }>) => {
      if (!supported.current) return event;
      reset();
      const selectionId = `goal-consent-${++sequence.current}`;
      selected.current = { sessionId: event.sessionId, selectionId };
      return { ...event, goalConsentId: selectionId };
    },
    [reset],
  );

  const handle = useCallback(
    (event: MobileServerEvent) => {
      if (event.type === "auth.ok" || event.type === "pair.ok") {
        supported.current =
          current.current.enabled && event.capabilities?.externalGoalConsent === 1;
        reset();
      }
      if (event.type !== "goal.consent.state" && event.type !== "goal.consent.result") return false;
      if (
        event.sessionId !== current.current.selection() ||
        event.sessionId !== selected.current?.sessionId ||
        event.selectionId !== selected.current.selectionId
      )
        return true;
      if (event.type === "goal.consent.state") {
        question.current = event;
        setState(event);
        finish();
      } else if (event.requestId === question.current?.consent?.requestId) {
        if (event.ok) {
          question.current = undefined;
          setState(undefined);
        }
        finish(!event.ok);
      }
      return true;
    },
    [reset, finish],
  );

  const reply = useCallback(
    (requestId: string, decision: Reply["decision"]) => {
      const snapshot = question.current;
      const consent = snapshot?.consent;
      if (
        !consent ||
        requestId !== consent.requestId ||
        submitting.current ||
        current.current.selection() !== snapshot.sessionId ||
        !current.current.writable()
      )
        return;
      submitting.current = true;
      setBusy(true);
      setFailed(false);
      const { goalId, revision } = consent;
      if (
        !current.current.send({
          type: "goal.consent.reply",
          sessionId: snapshot.sessionId,
          selectionId: snapshot.selectionId,
          requestId,
          goalId,
          revision,
          decision,
        })
      ) {
        finish(true);
        return;
      }
      timeout.current = setTimeout(() => finish(true), 12_000);
    },
    [finish],
  );

  return {
    handle,
    select,
    supported,
    consent: state?.consent && { ...state.consent, sessionId: state.sessionId, busy, failed },
    reply,
  };
}
