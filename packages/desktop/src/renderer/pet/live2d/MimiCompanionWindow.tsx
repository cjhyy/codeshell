import React, { useCallback, useEffect, useRef, useState } from "react";
import type { MimiCompanionApi, MimiCompanionState } from "../../../shared/mimi-companion";
import { effectAction, SPRITE_EFFECTS, type CharacterRenderer } from "./character-renderer";
import { companionLocomotion } from "./companion-locomotion";
import { companionActionLabel, companionYields } from "./companion-pose";
import { companionCueDuration } from "./sprite-animation";
import { CompanionBadge, CompanionHandoff } from "./CompanionBubbles";
import { CompanionMenu } from "./CompanionMenu";
import { PoseActor } from "./PoseActor";
import { SpriteActor } from "./SpriteActor";
import { useCompanionGesture } from "./useCompanionGesture";
import { WorkStateLayer } from "./WorkStateLayer";
import { useCompanionMotion } from "./useCompanionMotion";
import { useT } from "../../i18n";
import "./companion.css";

declare global {
  interface Window {
    mimiCompanion: MimiCompanionApi;
  }
}
export const CHARACTER_RENDERERS: Record<MimiCompanionState["appearance"], CharacterRenderer> = {
  "mimi-sprite": {
    id: "mimi-sprite",
    label: "Mimi 动画集",
    Actor: SpriteActor,
    effects: SPRITE_EFFECTS,
  },
  "shiro-sprite": {
    id: "shiro-sprite",
    label: "Shiro 姿势集",
    Actor: PoseActor,
    effects: SPRITE_EFFECTS,
    pace: "fly",
  },
  "maki-sprite": {
    id: "maki-sprite",
    label: "Maki 姿势集",
    Actor: PoseActor,
    effects: SPRITE_EFFECTS,
    pace: "fly",
  },
};

export function MimiCompanionWindow() {
  const [state, setState] = useState<MimiCompanionState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { t } = useT();
  // Callbacks registered once still speak the current language.
  const tRef = useRef(t);
  tRef.current = t;
  /** The activity whose move just made contact; shows the impact burst. */
  const [impact, setImpact] = useState<string | null>(null);
  const impactTimer = useRef<number | undefined>(undefined);
  const lastPosition = useRef<{ x: number; y: number } | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const poseRef = useRef<HTMLDivElement>(null);
  const effectsRef = useRef<HTMLDivElement>(null);
  const [cueActivity, setCueActivity] = useState<MimiCompanionState["activity"] | null>(null);
  const currentCue = useRef<MimiCompanionState["activity"] | null>(null);
  const cueTimer = useRef<number | undefined>(undefined);
  /** The one-shot gesture whose budget waits on the character's arrival. */
  const oneShot = useRef<string | undefined>(undefined);
  const seenActivities = useRef(new Set<string>());
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const visible = Boolean(state && (state.enabled || state.preview) && state.visible);
  const {
    hovered,
    held,
    menuOpen,
    moving,
    dragPosition,
    body,
    menu,
    bodyProps,
    interaction,
    closeMenu,
  } = useCompanionGesture({
    state,
    visible,
    onChat: (phase) =>
      setError(phase === "start" ? null : tRef.current("pet.companion.chatUnavailable")),
  });
  const humanActive = Boolean(state?.humanActive || hovered || held || menuOpen);
  const motion = useCompanionMotion({
    state,
    visible,
    humanActive,
    reducedMotion,
    dragging: !!dragPosition,
    root: rootRef,
    pose: poseRef,
    effects: effectsRef,
  });

  useEffect(() => {
    let alive = true;
    let receivedEvent = false;
    const off = window.mimiCompanion.onState((next) => {
      receivedEvent = true;
      if (alive) setState(next);
    });
    void window.mimiCompanion.getState().then(
      (next) => {
        if (alive && !receivedEvent) setState(next);
      },
      () => {
        if (alive) {
          const message = tRef.current("pet.companion.stateUnavailable");
          setError(message);
          window.mimiCompanion.ready({ error: message });
        }
      },
    );
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const changed = () => setReducedMotion(query.matches);
    query.addEventListener("change", changed);
    return () => {
      alive = false;
      off();
      query.removeEventListener("change", changed);
      window.clearTimeout(cueTimer.current);
      window.clearTimeout(impactTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!state) return;
    const activity = state.activity;
    const remember = () => {
      seenActivities.current.add(activity.id);
      if (seenActivities.current.size > 64)
        seenActivities.current.delete(seenActivities.current.values().next().value!);
    };
    const stop = () => {
      window.clearTimeout(cueTimer.current);
      cueTimer.current = undefined;
      currentCue.current = null;
      setCueActivity(null);
    };
    const play = (duration?: number) => {
      window.clearTimeout(cueTimer.current);
      currentCue.current = activity;
      setCueActivity(activity);
      cueTimer.current = duration === undefined ? undefined : window.setTimeout(stop, duration);
    };
    if (humanActive || !visible) {
      remember();
      stop();
      return;
    }
    // Looping effects (typing, scrolling, dragging…) last as long as their
    // operation; one-shot gestures start their budget once the walk arrives.
    const effects = (CHARACTER_RENDERERS[state.appearance] ?? CHARACTER_RENDERERS["mimi-sprite"])
      .effects;
    const sustained = activity.action === "type" || effects.loop.has(activity.action);
    const tail = activity.action === "type" ? 900 : 300;
    const previous = currentCue.current;
    if (activity.action === "idle") {
      // The host may clear its completion dwell before our readable typing tail.
      if (previous?.action === "type" && previous.phase === "end") return;
      stop();
      return;
    }
    if (previous?.id === activity.id) {
      // A repeated end or stale start must not extend/restart the same gesture.
      if (previous.phase === "end") return;
      if (activity.action === "error") play(companionCueDuration(state));
      else if (sustained && activity.phase === "end") play(tail);
      else if (activity.phase === "end") {
        currentCue.current = activity;
        setCueActivity(activity);
      }
      return;
    }
    stop();
    if (seenActivities.current.has(activity.id)) return;
    remember();
    if (activity.action === "type" || (sustained && activity.phase === "start")) {
      // Fast input can begin/end within one React render; its real completion
      // still receives a tail. An interrupted id is already consumed above.
      play(activity.phase === "end" ? tail : undefined);
      return;
    }
    // Runs before the travel effect below, so lastPosition is still the origin.
    const trip = companionLocomotion(lastPosition.current, state.position, {
      reducedMotion,
      immediate: Boolean(state.avoidInput) || !visible,
      pace: CHARACTER_RENDERERS[state.appearance]?.pace,
    });
    const arrival = trip.kind === "none" ? 0 : trip.duration;
    const remaining =
      companionCueDuration(state) + arrival - Math.max(0, Date.now() - activity.startedAt);
    oneShot.current = activity.id;
    if (remaining > 0) play(remaining);
  }, [state?.activity.id, state?.activity.action, state?.activity.phase, humanActive, visible]);

  // The motion engine moves her (director → composer → compositor). Pointer
  // targets arrive after their gesture began (the native cursor update): the
  // one-shot gesture plays where she arrives, not before.
  useEffect(() => {
    if (!state) return;
    const from = lastPosition.current;
    lastPosition.current = state.position;
    if (dragPosition) return;
    const trip = companionLocomotion(from, state.position, {
      reducedMotion,
      immediate: Boolean(state.avoidInput) || !visible,
      pace: CHARACTER_RENDERERS[state.appearance]?.pace,
    });
    const activity = state.activity;
    if (
      trip.kind !== "none" &&
      activity.phase === "start" &&
      oneShot.current === activity.id &&
      !humanActive &&
      visible
    ) {
      window.clearTimeout(cueTimer.current);
      currentCue.current = activity;
      setCueActivity(activity);
      cueTimer.current = window.setTimeout(
        () => {
          cueTimer.current = undefined;
          currentCue.current = null;
          setCueActivity(null);
        },
        trip.duration + companionCueDuration(state),
      );
    }
  }, [state?.position.x, state?.position.y]);

  const ready = useCallback(() => {
    setError(null);
    window.mimiCompanion.ready();
  }, []);
  const failed = useCallback((message: string) => {
    setError(message);
    window.mimiCompanion.ready({ error: message });
  }, []);
  if (!state) return null;
  const { Actor, effects } =
    CHARACTER_RENDERERS[state.appearance] ?? CHARACTER_RENDERERS["mimi-sprite"];
  const cueActive = Boolean(cueActivity && !humanActive && visible);
  // Waiting for the user, a refusal, or a window out of sight speaks first.
  const workNotice = state.work?.held
    ? t("pet.companion.heldForUser")
    : state.work?.refused
      ? t("pet.companion.inputRefused")
      : state.work?.visibility
        ? t("pet.companion.windowOutOfSight")
        : undefined;
  const presented =
    cueActive && cueActivity
      ? {
          ...state,
          activity: { ...cueActivity, action: effectAction(effects, cueActivity.action) },
        }
      : state;
  const typing = cueActive && ["type", "key"].includes(presented.activity.action);
  const targetEffect = cueActive && ["click", "scroll", "drag"].includes(presented.activity.action);
  const position = dragPosition ?? motion.position() ?? state.position;
  const yielding = companionYields(state, humanActive);
  // The docked widget's work badge, carried over her head: what needs the
  // human first, then finished work not yet seen, else a quiet "busy" dot.
  const attention = state.attention;
  const showAttention =
    Boolean(attention) && !state.preview && !menuOpen && !held && !state.handoff;
  return (
    <div
      className={reducedMotion ? "mimi-scene mimi-scene--still" : "mimi-scene"}
      aria-hidden={!visible}
      style={{ visibility: visible ? "visible" : "hidden" }}
    >
      {!humanActive && (
        <WorkStateLayer
          state={state}
          extra={motion.overlays}
          highlights={state.preferences?.highlights !== false}
        />
      )}
      <div ref={effectsRef} className="mimi-fx-layer" aria-hidden="true" />
      {targetEffect && state.target && (
        <div
          key={state.activity.id}
          className={`mimi-target mimi-target--${state.activity.action}`}
          style={{ left: state.target.x, top: state.target.y }}
        >
          {state.activity.action === "scroll" && <span>↕</span>}
          {impact === state.activity.id && <span className="mimi-impact" />}
        </div>
      )}
      <div
        ref={rootRef}
        className={`mimi-companion${held ? " mimi-companion--held" : ""}${hovered || held ? " mimi-companion--hover" : ""}${yielding ? " mimi-companion--yield" : ""}`}
        data-appearance={state.appearance}
        data-action={cueActive ? presented.activity.action : "idle"}
        data-perch={state.perch ?? "beside-target"}
        data-segment={motion.segment}
        style={{
          width: Math.round(state.size * 0.7),
          height: state.size,
          // The engine writes this every frame; a render repeats its last value.
          transform: `translate3d(${position.x}px, ${position.y}px, 0)`,
          transition: held || reducedMotion ? "none" : "width 180ms, height 180ms",
        }}
      >
        <button
          ref={body}
          type="button"
          className="mimi-companion__body"
          aria-label={t("pet.companion.bodyLabel")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          {...bodyProps}
        >
          <div ref={poseRef} className="mimi-companion__pose">
            <Actor
              state={presented}
              reducedMotion={reducedMotion}
              moving={moving ?? motion.facing}
              cueActive={cueActive}
              pose={motion.pose}
              onReady={ready}
              onError={failed}
              onContact={() => {
                setImpact(presented.activity.id);
                window.clearTimeout(impactTimer.current);
                impactTimer.current = window.setTimeout(() => setImpact(null), 320);
              }}
            />
          </div>
        </button>
        {/* Sitting on the field, the paws already type; the field is the keyboard. */}
        {typing && state.perch !== "on-field" && (
          <div
            className={`mimi-keyboard${presented.activity.phase === "end" ? " mimi-keyboard--settling" : ""}`}
            aria-label={t("pet.companion.cueLabel")}
          >
            {Array.from({ length: 12 }, (_, index) => (
              <i key={index} style={{ animationDelay: `${-index * 90}ms` }} />
            ))}
          </div>
        )}
        {state.preview && (
          <div className="mimi-companion__preview">{t("pet.companion.preview")}</div>
        )}
        {(error || cueActive || state.control?.stopped || workNotice) && (
          <div
            className="mimi-companion__activity"
            role="status"
            data-notice={error || state.control?.stopped || workNotice ? "true" : undefined}
          >
            {error ??
              (state.control?.stopped && !cueActive
                ? t("pet.companion.computerStopped")
                : undefined) ??
              workNotice ??
              (presented.activity.action === "type"
                ? presented.activity.phase === "start"
                  ? t("pet.companion.typing")
                  : t("pet.companion.typed")
                : companionActionLabel(presented))}
          </div>
        )}
        {showAttention && attention && (
          <CompanionBadge attention={attention} interaction={interaction} onError={setError} />
        )}
        {state.handoff && !menuOpen && !held && (
          <CompanionHandoff state={state} interaction={interaction} onError={setError} />
        )}
        {menuOpen && <CompanionMenu state={state} menuRef={menu} close={closeMenu} />}
      </div>
    </div>
  );
}
