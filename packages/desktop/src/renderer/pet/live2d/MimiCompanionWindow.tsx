import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  companionWidth,
  type MimiCompanionApi,
  type MimiCompanionState,
} from "../../../shared/mimi-companion";
import { effectAction, SPRITE_EFFECTS, type CharacterRenderer } from "./character-renderer";
import { companionActionLabel, companionYields } from "./companion-pose";
import { companionCueDuration } from "./sprite-animation";
import { spriteCharacter } from "./sprite-characters";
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
  "ikun-sprite": {
    id: "ikun-sprite",
    label: "iKun 动画集",
    Actor: SpriteActor,
    effects: SPRITE_EFFECTS,
  },
  "shiro-sprite": {
    id: "shiro-sprite",
    label: "Shiro 姿势集",
    Actor: PoseActor,
    effects: SPRITE_EFFECTS,
  },
  "maki-sprite": {
    id: "maki-sprite",
    label: "Maki 姿势集",
    Actor: PoseActor,
    effects: SPRITE_EFFECTS,
  },
};

const scrollArrows = { up: "↑", down: "↓", left: "←", right: "→" } as const;
const scrollPose = {
  up: { peak: "translateY(-8px) scaleY(1.05)", held: "translateY(-2px)" },
  down: { peak: "translateY(8px) scaleY(0.95)", held: "translateY(2px)" },
  left: { peak: "translateX(-7px) rotate(-9deg)", held: "translateX(-2px) rotate(-2deg)" },
  right: { peak: "translateX(7px) rotate(9deg)", held: "translateX(2px) rotate(2deg)" },
} as const;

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
  const rootRef = useRef<HTMLDivElement>(null);
  const poseRef = useRef<HTMLDivElement>(null);
  const scrollPoseRef = useRef<HTMLDivElement>(null);
  const previousScrollPose = useRef("none");
  const effectsRef = useRef<HTMLDivElement>(null);
  const [cueActivity, setCueActivity] = useState<MimiCompanionState["activity"] | null>(null);
  const currentCue = useRef<MimiCompanionState["activity"] | null>(null);
  const cueTimer = useRef<number | undefined>(undefined);
  const pausedCue = useRef<string | undefined>(undefined);
  const seenActivities = useRef(new Set<string>());
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const visible = Boolean(state && (state.enabled || state.preview) && state.visible);
  const inputStopped = state?.control?.stopped === true;
  const failedCue = state?.activity.phase === "end" && state.activity.failed === true;
  // Behind another window the work goes on, and so does she, where she stands:
  // most people keep something else in front while the model works.
  const workPaused = Boolean(state?.work?.held || state?.work?.visibility === "closed");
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
    if (humanActive || !visible || inputStopped || failedCue) {
      pausedCue.current = undefined;
      remember();
      stop();
      return;
    }
    if (workPaused) {
      pausedCue.current = activity.id;
      stop();
      return;
    }
    const resumed = pausedCue.current === activity.id;
    pausedCue.current = undefined;
    // A covered operation can end and clear its visibility notice together.
    // Only resume the gesture if that operation is still in progress.
    if (resumed && activity.phase === "end") {
      remember();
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
    if (!resumed && seenActivities.current.has(activity.id)) return;
    remember();
    if (activity.action === "type" || (sustained && activity.phase === "start")) {
      // Fast input can begin/end within one React render; its real completion
      // still receives a tail. An interrupted id is already consumed above.
      play(activity.phase === "end" ? tail : undefined);
      return;
    }
    if (activity.action === "click" || activity.action === "observe") {
      play();
      return;
    }
    const remaining = companionCueDuration(state) - Math.max(0, Date.now() - activity.startedAt);
    if (remaining > 0) play(remaining);
  }, [
    state?.activity.id,
    state?.activity.action,
    state?.activity.phase,
    humanActive,
    visible,
    inputStopped,
    workPaused,
    failedCue,
  ]);

  // A click can finish after the paint timeout while the actor is still
  // traveling to it. The cue gets its full visible beat on arrival.
  const waitingForGesture = Boolean(
    state?.target &&
    motion.operationId !== state.activity.id &&
    (state.activity.phase === "start" ||
      (state.activity.action === "click" && motion.travelingTo === state.activity.id)),
  );
  useEffect(() => {
    if (
      !state ||
      !cueActivity ||
      waitingForGesture ||
      (cueActivity.action !== "click" && cueActivity.action !== "observe")
    )
      return;
    const id = cueActivity.id;
    const timer = window.setTimeout(
      () => {
        if (currentCue.current?.id !== id) return;
        currentCue.current = null;
        setCueActivity(null);
      },
      companionCueDuration({ ...state, activity: cueActivity }),
    );
    return () => window.clearTimeout(timer);
  }, [cueActivity?.id, cueActivity?.action, waitingForGesture]);

  const ready = useCallback(() => {
    setError(null);
    window.mimiCompanion.ready();
  }, []);
  const failed = useCallback((message: string) => {
    setError(message);
    window.mimiCompanion.ready({ error: message });
  }, []);
  const canShowCue = visible && !humanActive && !inputStopped && !workPaused && !failedCue;
  const scrollGestureId =
    cueActivity?.action === "scroll" && canShowCue ? cueActivity.id : undefined;
  const scrollDirection = cueActivity?.scrollDirection;
  const scrollPhase = cueActivity?.phase;
  useLayoutEffect(() => {
    const node = scrollPoseRef.current;
    if (!scrollGestureId || reducedMotion || !node?.animate) {
      previousScrollPose.current = "none";
      return;
    }
    const from = { transform: previousScrollPose.current };
    const lean = scrollDirection
      ? scrollPose[scrollDirection]
      : { peak: "scaleY(0.96)", held: "scaleY(0.99)" };
    const animation =
      scrollPhase === "end"
        ? node.animate([from, { transform: "none" }], { duration: 150, easing: "ease-out" })
        : node.animate([from, { transform: lean.peak, offset: 0.28 }, { transform: lean.held }], {
            duration: 300,
            easing: "ease-out",
            fill: "forwards",
          });
    return () => {
      previousScrollPose.current = getComputedStyle(node).transform;
      animation.cancel();
    };
  }, [scrollGestureId, scrollDirection, scrollPhase, reducedMotion]);
  if (!state) return null;
  const { Actor, effects } =
    CHARACTER_RENDERERS[state.appearance] ?? CHARACTER_RENDERERS["mimi-sprite"];
  const highlights = state.preferences?.highlights !== false;
  const cueActive = Boolean(cueActivity && canShowCue);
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
  const scrollStatusDirection =
    cueActive &&
    !state.target &&
    !error &&
    !workNotice &&
    highlights &&
    presented.activity.action === "scroll"
      ? presented.activity.scrollDirection
      : undefined;
  // Show the lock immediately. Hands, keys and the tap ring belong to the
  // operation once the director reaches its perform segment.
  const approaching =
    waitingForGesture &&
    (state.activity.action === "click" ||
      state.activity.action === "type" ||
      state.activity.action === "key" ||
      state.activity.action === "drag");
  const gestureActive = cueActive && !approaching;
  const typing = gestureActive && ["type", "key"].includes(presented.activity.action);
  const typingFinished = typing && presented.activity.phase === "end";
  const hasKeyboard = spriteCharacter(state.appearance).acting.keyboard;
  const targetEffect =
    highlights &&
    cueActive &&
    (presented.activity.action === "drag" ||
      (gestureActive && ["click", "scroll"].includes(presented.activity.action)));
  const position = dragPosition ?? motion.position() ?? state.position;
  // Anchor this short extension to the actual rim, independent of the
  // character's typing bounce. Her legs remain outside the editable area.
  const field =
    state.perch === "on-field" &&
    motion.segment !== "travel" &&
    !humanActive &&
    !inputStopped &&
    !state.pinned &&
    !state.work?.visibility &&
    !state.work?.held &&
    highlights
      ? state.stage?.element
      : undefined;
  // Behind another window she has no way to go: the time it would take is part
  // of the gesture she does where she stands.
  const { arriveMs = 0, contactMs = 0, performMs } = state.activity.tempo ?? {};
  const tempo = !state.work?.visibility
    ? motion.tempo
    : state.activity.tempo && {
        contactMs: arriveMs + contactMs,
        ...(performMs === undefined ? {} : { performMs: arriveMs + performMs }),
      };
  const width = companionWidth(state.size);
  const seatX = state.position.x + width / 2;
  const fieldEdge = field && (seatX < field.x ? field.x : field.x + field.width);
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
      {!humanActive && !inputStopped && (
        <WorkStateLayer
          state={state}
          extra={motion.overlays}
          highlights={highlights}
          approaching={approaching}
        />
      )}
      {field && fieldEdge !== undefined && Math.abs(fieldEdge - seatX) < state.size && (
        <span
          className="mimi-field-seat"
          aria-hidden="true"
          style={{
            left: Math.min(fieldEdge, seatX),
            width: Math.abs(fieldEdge - seatX),
            top: field.y,
          }}
        />
      )}
      <div ref={effectsRef} className="mimi-fx-layer" aria-hidden="true" />
      {targetEffect && state.target && (
        <div
          key={state.activity.id}
          className={`mimi-target mimi-target--${state.activity.action}`}
          data-phase={presented.activity.phase}
          style={{
            left: state.target.x,
            top: state.target.y,
            ...(state.activity.dragDurationMs !== undefined
              ? { "--mimi-drag-travel": `${state.activity.dragDurationMs}ms` }
              : {}),
          }}
        >
          {presented.activity.action === "scroll" && (
            <span>
              {presented.activity.scrollDirection
                ? scrollArrows[presented.activity.scrollDirection]
                : "↕"}
            </span>
          )}
          {presented.activity.action === "click" &&
            presented.activity.clickVariant === "double" && (
              <span className="mimi-target__second-tap" aria-hidden="true" />
            )}
          {presented.activity.action === "click" &&
            presented.activity.clickVariant === "context" && (
              <span className="mimi-target__menu" aria-hidden="true" />
            )}
          {impact === state.activity.id && <span className="mimi-impact" />}
        </div>
      )}
      <div
        ref={rootRef}
        className={`mimi-companion${held ? " mimi-companion--held" : ""}${hovered || held ? " mimi-companion--hover" : ""}${yielding ? " mimi-companion--yield" : ""}`}
        data-appearance={state.appearance}
        data-pose-actor={Actor === PoseActor || undefined}
        data-action={cueActive ? presented.activity.action : "idle"}
        data-gesture-id={gestureActive && !typingFinished ? presented.activity.id : undefined}
        data-perch={state.perch ?? "beside-target"}
        data-segment={motion.segment}
        style={{
          width: Math.round(width),
          height: state.size,
          // The engine writes this every frame; a render repeats its last value.
          transform: `translate3d(${position.x}px, ${position.y}px, 0)`,
          transition:
            held || reducedMotion || state.avoidInput ? "none" : "width 180ms, height 180ms",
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
            <div
              ref={scrollPoseRef}
              className="mimi-companion__scroll-pose"
              data-scroll-id={scrollGestureId}
            >
              <Actor
                state={presented}
                reducedMotion={reducedMotion}
                moving={moving ?? motion.facing}
                trip={moving ? undefined : motion.trip}
                tempo={tempo}
                approaching={cueActive && approaching}
                cueActive={gestureActive && !typingFinished}
                pose={motion.pose}
                onReady={ready}
                onError={failed}
                onThrow={motion.throwBall}
                onContact={(activityId) => {
                  setImpact(activityId);
                  window.clearTimeout(impactTimer.current);
                  impactTimer.current = window.setTimeout(() => setImpact(null), 320);
                }}
              />
            </div>
          </div>
        </button>
        {/* Sitting on the field, the paws already type; the field is the keyboard. */}
        {typing && state.perch !== "on-field" && !hasKeyboard && (
          <div
            className={`mimi-keyboard${typingFinished ? " mimi-keyboard--settling" : ""}`}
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
        {(error || (cueActive && !presented.activity.act) || inputStopped || workNotice) && (
          <div
            className="mimi-companion__activity"
            role="status"
            data-notice={error || inputStopped || workNotice ? "true" : undefined}
            data-scroll-direction={scrollStatusDirection}
            data-phase={scrollStatusDirection ? presented.activity.phase : undefined}
          >
            {error ??
              (inputStopped ? t("pet.companion.computerStopped") : undefined) ??
              workNotice ??
              (presented.activity.action === "type"
                ? presented.activity.phase === "start"
                  ? t("pet.companion.typing")
                  : t("pet.companion.typed")
                : scrollStatusDirection
                  ? `${scrollArrows[scrollStatusDirection]} ${companionActionLabel(presented)}`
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
