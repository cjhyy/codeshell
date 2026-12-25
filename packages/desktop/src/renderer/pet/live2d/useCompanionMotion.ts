import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  COMPANION_CELL,
  companionWidth,
  type MimiCompanionRect,
  type MimiCompanionState,
} from "../../../shared/mimi-companion";
import { targetOnLeft } from "./acting";
import type { CharacterTrip } from "./character-renderer";
import { compose, type Composition, type LastPicks } from "./companion-composer";
import {
  applyComposition,
  composeFrame,
  CompositorLoop,
  instanceEnd,
  pathMotion,
  poseTransformCss,
  pruneInstances,
  type AtomInstance,
  type Frame,
  type Motion,
} from "./companion-compositor";
import { CompanionDirector, type Segment } from "./companion-director";
import {
  DEFAULT_MOTION_PROFILE,
  mergeProfile,
  validateProfile,
  type Anchor,
  type MotionAction,
  type MotionProfile,
} from "./motion-profile";
import { ballAt, type ActTempo, type BallFlight } from "./sprite-act";
import { spriteCharacter } from "./sprite-characters";

/** The defaults with the user's edited rules (Settings), validated; unreadable
 * parts are skipped, so a bad edit can never leave her without a pose. */
export function editedProfile(text: string | undefined): MotionProfile {
  if (!text) return DEFAULT_MOTION_PROFILE;
  try {
    const diff = JSON.parse(text);
    return validateProfile(mergeProfile(DEFAULT_MOTION_PROFILE, diff)).profile;
  } catch {
    return DEFAULT_MOTION_PROFILE;
  }
}
import type { WorkOverlay, WorkOverlayKind } from "./WorkStateLayer";

type Point = { x: number; y: number };
/** Running for its own sake is no dash to a control. */
const RUN_ACT_MS = 1_300;
const ACTIONS = new Set<string>(["click", "type", "key", "scroll", "drag", "observe", "working"]);
/** Overlays the base work-state layer already draws from state. */
const BASE_OVERLAYS = new Set(["outline", "pill", "lock-on", "focus-glow", "ripple", "check"]);
const EXTRA_OVERLAYS = new Set<WorkOverlayKind>([
  "press",
  "shimmer",
  "scan",
  "scroll-trail",
  "shake-red",
]);
const GLYPHS: Record<string, string> = {
  note: "♪",
  spark: "✦",
  rain: "╎",
  "impact-star": "✸",
  "thought-dots": "…",
  exclaim: "!",
  "sweat-drop": "💧",
  cloud: "☁",
};

export interface CompanionMotion {
  segment: Segment["kind"];
  operationId?: string;
  travelingTo?: string;
  /** Pose the composition picked (among equivalent ones), for the actor. */
  pose?: string;
  /** Travel direction while flying, for facing. */
  facing: "left" | "right" | null;
  trip?: CharacterTrip;
  /** The gesture's beat, counted from when it was announced. */
  tempo?: ActTempo;
  overlays: WorkOverlay[];
}

/** Where an anchor is, local to the overlay surface. */
function anchorPoint(anchor: Anchor, root: Point, state: MimiCompanionState): Point {
  const width = companionWidth(state.size);
  switch (anchor) {
    case "feet":
      return { x: root.x + width / 2, y: root.y + state.size - 28 };
    case "contact":
    case "target":
      return state.target ?? { x: root.x + width / 2, y: root.y + state.size * 0.6 };
    case "element": {
      const rect = state.stage?.element;
      return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : root;
    }
    case "window": {
      const rect = state.stage?.window;
      return rect ? { x: rect.x + rect.width / 2, y: rect.y + 12 } : root;
    }
    default:
      return { x: root.x + width / 2, y: root.y + state.size * 0.4 };
  }
}

/** Pooled, transform/opacity-only nodes for particles, fx and sfx. */
const pools = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
function drawEffects(layer: HTMLElement, frame: Frame, state: MimiCompanionState): void {
  let nodes = pools.get(layer);
  if (!nodes) pools.set(layer, (nodes = new Map()));
  const live = new Set<string>();
  const offset = state.windowOrigin;
  const effectPoint = (anchor: Anchor, origin?: Point): Point =>
    origin
      ? { x: origin.x - (offset?.x ?? 0), y: origin.y - (offset?.y ?? 0) }
      : anchorPoint(anchor, frame.root, state);
  const place = (
    key: string,
    kind: string,
    shape: string,
    at: Point,
    opacity: number,
    text = "",
  ) => {
    live.add(key);
    let node = nodes.get(key);
    if (!node) {
      node = document.createElement("i");
      node.dataset.key = key;
      node.className = `mimi-fx mimi-fx--${kind}`;
      node.dataset.shape = shape;
      node.textContent = text || GLYPHS[shape] || "";
      layer.appendChild(node);
      nodes.set(key, node);
    }
    node.style.transform = `translate3d(${at.x}px, ${at.y}px, 0)`;
    node.style.opacity = String(opacity);
  };
  for (const particle of frame.particles) {
    const base = effectPoint(particle.anchor, particle.origin);
    place(
      particle.key,
      "particle",
      particle.shape,
      { x: base.x + particle.dx, y: base.y + particle.dy },
      particle.opacity,
    );
  }
  for (const effect of frame.fx) {
    const spec = effect.atom.spec;
    if (spec.kind !== "fx") continue;
    place(effect.key, "fx", spec.shape, effectPoint(spec.anchor, effect.origin), effect.opacity);
  }
  for (const effect of frame.sfx) {
    const spec = effect.atom.spec;
    if (spec.kind !== "sfx") continue;
    const at = effectPoint(spec.anchor, effect.origin);
    place(effect.key, "sfx", "word", { x: at.x, y: at.y - 26 }, effect.opacity, effect.atom.word);
  }
  for (const [key, node] of nodes)
    if (!live.has(key)) {
      node.remove();
      nodes.delete(key);
    }
}

interface ThrownBall {
  flight: BallFlight;
  startedAt: number;
  node?: HTMLElement;
}

/** Draw the ball where it is now. False: it is back in her hands, or gone. */
function drawBall(
  layer: HTMLElement,
  ball: ThrownBall,
  now: number,
  root: Point,
  state: MimiCompanionState,
): boolean {
  const drawn = spriteCharacter(state.appearance).acting.ball;
  const width = companionWidth(state.size);
  const hands = { x: root.x + width * 0.75, y: root.y + state.size * 0.62 };
  const at = drawn && ballAt(ball.flight, now - ball.startedAt, hands);
  if (!at) {
    ball.node?.remove();
    return false;
  }
  const unit = width / COMPANION_CELL.width;
  const size = drawn.size * unit;
  if (!ball.node) {
    const { width: cellWidth, height: cellHeight } = COMPANION_CELL;
    const { columns, rows } = spriteCharacter(state.appearance).acting.base;
    const left = (drawn.column * cellWidth + drawn.x - drawn.size / 2) * unit;
    const top = (drawn.row * cellHeight + drawn.y - drawn.size / 2) * unit;
    const node = document.createElement("i");
    node.className = "mimi-ball";
    node.style.width = node.style.height = `${size}px`;
    node.style.backgroundImage = `url(${spriteCharacter(state.appearance).atlas})`;
    node.style.backgroundSize = `${columns * cellWidth * unit}px ${rows * cellHeight * unit}px`;
    node.style.backgroundPosition = `${-left}px ${-top}px`;
    layer.appendChild(node);
    ball.node = node;
  }
  ball.node.style.transform = `translate3d(${at.x - size / 2}px, ${at.y - size / 2}px, 0) rotate(${at.turn}deg)`;
  return true;
}

function overlaysOf(composition: Composition, state: MimiCompanionState): WorkOverlay[] {
  const out: WorkOverlay[] = [];
  for (const atom of composition.overlays) {
    const spec = atom.spec;
    if (spec.kind !== "overlay" || BASE_OVERLAYS.has(spec.effect)) continue;
    const kind = spec.effect as WorkOverlayKind;
    if (!EXTRA_OVERLAYS.has(kind)) continue;
    const rect =
      spec.anchor === "element"
        ? state.stage?.element
        : spec.anchor === "window"
          ? state.stage?.window
          : undefined;
    const point = spec.anchor === "target" ? state.target : undefined;
    if (!rect && !point) continue;
    out.push({
      id: `${kind}-${atom.name}`,
      kind,
      ...(rect ? { rect } : {}),
      ...(point ? { point } : {}),
    });
  }
  return out;
}

/** Drives the character from the director → composer → compositor pipeline. */
export function useCompanionMotion(options: {
  state: MimiCompanionState | null;
  visible: boolean;
  humanActive: boolean;
  reducedMotion: boolean;
  dragging: boolean;
  root: RefObject<HTMLDivElement | null>;
  pose: RefObject<HTMLDivElement | null>;
  effects: RefObject<HTMLDivElement | null>;
}): CompanionMotion & { position(): Point | undefined; throwBall(flight: BallFlight): void } {
  const { state } = options;
  const live = useRef(options);
  live.current = options;
  const director = useRef<CompanionDirector | null>(null);
  const frame = useRef<Frame | null>(null);
  const instances = useRef<AtomInstance[]>([]);
  const motion = useRef<Motion | undefined>(undefined);
  const lastPicks = useRef<LastPicks | undefined>(undefined);
  const segmentId = useRef<number>(-1);
  const frameLoop = useRef<CompositorLoop | null>(null);
  const cueOnLastFrame = useRef<string | undefined>(undefined);
  const ball = useRef<ThrownBall | undefined>(undefined);
  // A window move or resize can put the same operation's outline somewhere
  // else between animation frames. Acknowledge the newly committed geometry
  // only after it has had a frame to paint there.
  useLayoutEffect(() => {
    cueOnLastFrame.current = undefined;
  }, [
    state?.target?.x,
    state?.target?.y,
    state?.stage?.element?.x,
    state?.stage?.element?.y,
    state?.stage?.element?.width,
    state?.stage?.element?.height,
    state?.windowOrigin?.x,
    state?.windowOrigin?.y,
  ]);
  const seen = useRef<{
    id?: string;
    phase?: string;
    at?: Point;
    dragDurationMs?: number;
    window?: MimiCompanionRect;
    avoidInput?: boolean;
    reducedMotion?: boolean;
    held?: boolean;
    stopped?: boolean;
    hidden?: boolean;
  }>({});
  const [view, setView] = useState<CompanionMotion>({
    segment: "rest",
    facing: null,
    overlays: [],
  });

  const profileText = state?.preferences?.motionProfile;
  const profile = useRef<{ text?: string; value: MotionProfile }>({
    value: DEFAULT_MOTION_PROFILE,
  });
  if (profile.current.text !== profileText) {
    profile.current = { text: profileText, value: editedProfile(profileText) };
    // New timings and rules: a fresh director, from where she is now.
    if (director.current && state)
      director.current = new CompanionDirector(profile.current.value, {
        now: () => performance.now(),
        position: frame.current?.root ?? state.position,
      });
  }
  if (state && !director.current)
    director.current = new CompanionDirector(profile.current.value, {
      now: () => performance.now(),
      position: state.position,
    });

  // Host state → director inputs (only what changed).
  useEffect(() => {
    const d = director.current;
    if (!state || !d) return;
    const activity = state.activity;
    const last = seen.current;
    const here = frame.current?.root;
    const stopped = state.control?.stopped === true;
    const interrupted = activity.action === "idle" && activity.id !== last.id;
    if ((stopped && !last.stopped) || interrupted) {
      // An explicit stop or return to idle ends the old performance and its fading effects.
      d.send({ type: "cancel", from: here ?? state.position });
      instances.current = [];
    }
    const field = state.stage?.element;
    const windowFrame = state.stage?.window;
    const previousWindow = last.window;
    const segment = d.segment;
    // A seated typing pose belongs to the field. Translate it with the whole
    // window; a new field or a resized layout still gets its approach.
    const followsWindow =
      activity.action === "type" &&
      segment.kind === "perform" &&
      segment.opId === activity.id &&
      windowFrame &&
      previousWindow &&
      windowFrame.width === previousWindow.width &&
      windowFrame.height === previousWindow.height &&
      (windowFrame.x !== previousWindow.x || windowFrame.y !== previousWindow.y);
    // If she is covering the field, free it on the next frame. Otherwise
    // the normal trip to its rim stays visible. A batch step leaves her the
    // time to walk away before its input.
    const coveringField =
      here &&
      state.avoidInput &&
      !activity.tempo &&
      (!field ||
        (here.x < field.x + field.width &&
          here.x + companionWidth(state.size) > field.x &&
          here.y < field.y + field.height &&
          here.y + state.size > field.y));
    const from = followsWindow || coveringField || options.reducedMotion ? state.position : here;
    const isDrag = activity.action === "drag";
    // Reduced motion places the actor once while the pointer marker follows the drag.
    const parkedDrag = isDrag && options.reducedMotion && last.reducedMotion;
    if (!stopped && activity.id !== last.id) {
      if (ACTIONS.has(activity.action) && activity.phase === "start")
        d.send({
          type: "op-start",
          id: activity.id,
          action: activity.action as MotionAction,
          target: state.position,
          ...(state.element ? { element: state.element } : {}),
          ...(from ? { from } : {}),
          ...(activity.tempo ? { tempo: activity.tempo } : {}),
          ...(activity.act === "run" ? { travelMs: RUN_ACT_MS } : {}),
          runId: activity.id.split(":")[0],
        });
      else if (activity.action === "complete" || activity.action === "error")
        d.send({ type: "outcome", outcome: activity.action === "complete" ? "complete" : "error" });
    } else if (
      !stopped &&
      !parkedDrag &&
      activity.phase === "start" &&
      last.at &&
      (last.at.x !== state.position.x ||
        last.at.y !== state.position.y ||
        (coveringField && !last.avoidInput) ||
        (options.reducedMotion && !last.reducedMotion) ||
        (isDrag && last.reducedMotion && !options.reducedMotion))
    ) {
      d.send({
        type: "op-move",
        ...(isDrag && !options.reducedMotion && activity.dragDurationMs !== last.dragDurationMs
          ? { durationMs: activity.dragDurationMs }
          : {}),
        id: activity.id,
        target: state.position,
        ...(from ? { from } : {}),
      });
    }
    if (
      !stopped &&
      activity.phase === "end" &&
      (activity.id !== last.id || last.phase !== "end") &&
      ACTIONS.has(activity.action)
    ) {
      if (activity.failed && activity.id === last.id) instances.current = [];
      d.send({ type: "op-end", id: activity.id, failed: activity.failed, from: here });
    }
    const held = !!state.work?.held || stopped;
    if (held !== !!last.held) d.send({ type: "hold", held });
    const hidden = !!state.work?.visibility;
    if (hidden !== !!last.hidden) {
      if (hidden) instances.current = [];
      d.send({ type: "visibility", visible: !hidden });
    }
    seen.current = {
      id: activity.id,
      phase: activity.phase,
      at: state.position,
      dragDurationMs: activity.dragDurationMs,
      window: windowFrame,
      avoidInput: state.avoidInput,
      reducedMotion: options.reducedMotion,
      held,
      stopped,
      hidden,
    };
  }, [state, options.reducedMotion]);

  useEffect(() => {
    // No frames, nothing to animate (non-browser test environments).
    if (typeof requestAnimationFrame !== "function" || typeof cancelAnimationFrame !== "function")
      return;
    let lastReduced: boolean | undefined;
    let lastIntensity: string | undefined;
    let lastProfile: MotionProfile | undefined;
    let painted: string | undefined;
    let performingId: string | undefined;
    const loop = new CompositorLoop((now) => {
      const { state, visible, reducedMotion, humanActive, dragging, root, pose, effects } =
        live.current;
      const d = director.current;
      if (!state || !d) return;
      const segment = d.tick();
      const intensity = state.preferences?.motion ?? "standard";
      if (
        segment.id !== segmentId.current ||
        reducedMotion !== lastReduced ||
        intensity !== lastIntensity ||
        lastProfile !== profile.current.value
      ) {
        // Switching to reduced motion immediately retires any moving particles
        // or modifiers, even when the current operation stays the same.
        if (reducedMotion && !lastReduced) instances.current = [];
        lastReduced = reducedMotion;
        lastIntensity = intensity;
        lastProfile = profile.current.value;
        segmentId.current = segment.id;
        const composition = compose(segment, profile.current.value, {
          intensity,
          reducedMotion,
          lastPicks: lastPicks.current,
        });
        lastPicks.current = composition.picks;
        const contact = anchorPoint("contact", segment.to, state);
        const offset = state.windowOrigin;
        instances.current = applyComposition(instances.current, composition, segment, now, {
          x: contact.x + (offset?.x ?? 0),
          y: contact.y + (offset?.y ?? 0),
        });
        motion.current = pathMotion(
          segment,
          composition,
          frame.current
            ? { position: frame.current.root, velocity: frame.current.velocity }
            : undefined,
        );
        const dx = segment.to.x - segment.from.x;
        const dy = segment.to.y - segment.from.y;
        const curve = motion.current?.plan.curve;
        // Once the drag gesture is visible, keep it while following the same drag.
        const followingDrag = segment.context.action === "drag" && segment.opId === performingId;
        if (segment.kind === "travel" && !followingDrag) performingId = undefined;
        if (segment.kind === "perform") performingId = segment.opId;
        // Her window may go out of sight, or come back, while she is between
        // two places; her legs move whenever she does.
        const walks =
          segment.kind === "travel"
            ? !followingDrag
            : segment.kind === "background" && Math.hypot(dx, dy) >= 4;
        setView({
          segment: segment.kind,
          operationId: performingId,
          travelingTo: segment.kind === "travel" ? segment.opId : undefined,
          pose: composition.pose?.spec.kind === "pose" ? composition.pose.spec.pose : undefined,
          facing: walks && Math.abs(dx) > 4 ? (dx < 0 ? "left" : "right") : null,
          trip: walks
            ? {
                id: segment.id,
                ...(curve && curve !== "hermite" ? { curve } : {}),
                ms: segment.durationMs ?? 0,
                distance: Math.hypot(dx, dy),
                // Straight up or down, her face stays with the control.
                toLeft: Math.abs(dx) > 4 ? dx < 0 : targetOnLeft(state),
                vertical: Math.abs(dx) * 2 < Math.abs(dy),
              }
            : undefined,
          tempo: segment.kind === "perform" ? d.gestureTempo(now) : undefined,
          overlays: overlaysOf(composition, state),
        });
      }
      instances.current = pruneInstances(instances.current, now);
      // Manual placement owns the position until the host unpins it for work.
      const next = composeFrame(instances.current, now, {
        motion: reducedMotion || state.pinned ? undefined : motion.current,
        rest: state.pinned ? state.position : segment.to,
      });
      frame.current = next;
      // The human's drag moves the body directly; the engine resumes after.
      if (root.current && !dragging)
        root.current.style.transform = `translate3d(${next.root.x}px, ${next.root.y}px, 0)`;
      const { activity } = state;
      const scroll = activity.action === "scroll";
      const nearTarget =
        scroll || Math.hypot(next.root.x - state.position.x, next.root.y - state.position.y) <= 8;
      const cueEligible =
        activity.id !== painted &&
        activity.phase === "start" &&
        (segment.kind === "perform" || segment.kind === "travel") &&
        segment.opId === activity.id &&
        (scroll ||
          activity.action === "click" ||
          activity.action === "type" ||
          activity.action === "key" ||
          activity.action === "drag") &&
        visible &&
        !humanActive &&
        !dragging &&
        root.current &&
        state.target &&
        state.preferences?.highlights !== false &&
        !state.work?.visibility &&
        !state.work?.held &&
        !state.control?.stopped;
      // Close enough to point or type while the final few points of travel
      // settle. Keep the existing path and velocity instead of snapping.
      if (cueEligible && nearTarget && !scroll && performingId !== activity.id) {
        performingId = activity.id;
        setView((current) => ({
          ...current,
          operationId: activity.id,
          facing: null,
          trip: undefined,
          tempo: d.gestureTempo(now),
        }));
      }
      // The input waits until she is there: the app changes when she touches
      // it, not while she is still on her way.
      const gesture = nearTarget && root.current?.getAttribute("data-gesture-id") === activity.id;
      const cueReady = cueEligible && gesture;
      if (cueReady && cueOnLastFrame.current === activity.id) {
        window.mimiCompanion.targetPainted(activity.id);
        painted = activity.id;
      }
      cueOnLastFrame.current = cueReady ? activity.id : undefined;
      if (pose.current) pose.current.style.transform = humanActive ? "" : poseTransformCss(next);
      if (effects.current)
        drawEffects(
          effects.current,
          humanActive || state.control?.stopped || state.work?.visibility
            ? { ...next, particles: [], fx: [], sfx: [] }
            : next,
          state,
        );
      const inTheWay = humanActive || state.control?.stopped || state.work?.visibility;
      if (ball.current && effects.current) {
        if (inTheWay) ball.current.node?.remove();
        if (inTheWay || !drawBall(effects.current, ball.current, now, next.root, state))
          ball.current = undefined;
      }
      // A reduced-motion performance contains only poses and static overlays.
      // Keep ticking until any pending cue has painted; without a target or
      // highlights there is no acknowledgement to wait for. State changes wake
      // the loop when the action ends, moves or returns from the background.
      const staticPerformance =
        reducedMotion &&
        (((!cueEligible || painted === activity.id) && segment.kind === "perform") ||
          (segment.kind === "background" && segment.context.stage === "during") ||
          (segment.kind === "hold" && segment.context.stage === "long")) &&
        segment.durationMs === null &&
        instances.current.every((i) => i.startAt <= now && instanceEnd(i) === Infinity);
      const resting =
        segment.kind === "rest" &&
        !ball.current &&
        instances.current.every((i) => i.atom.spec.kind === "pose");
      if (staticPerformance || resting) loop.stop();
    });
    frameLoop.current = loop;
    return () => {
      loop.stop();
      frameLoop.current = null;
    };
  }, []);

  useEffect(() => {
    if (options.visible) frameLoop.current?.start();
    else {
      cueOnLastFrame.current = undefined;
      frameLoop.current?.stop();
    }
  }, [state, options.visible, options.reducedMotion, options.humanActive, options.dragging]);

  const throwBall = useCallback((flight: BallFlight) => {
    ball.current?.node?.remove();
    ball.current = { flight, startedAt: performance.now() };
    frameLoop.current?.start();
  }, []);

  return {
    ...view,
    position: () => (state?.pinned ? state.position : frame.current?.root),
    throwBall,
  };
}
