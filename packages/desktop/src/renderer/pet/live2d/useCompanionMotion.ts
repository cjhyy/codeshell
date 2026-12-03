import { useEffect, useRef, useState, type RefObject } from "react";
import type { MimiCompanionState } from "../../../shared/mimi-companion";
import { compose, type Composition, type LastPicks } from "./companion-composer";
import {
  applyComposition,
  composeFrame,
  CompositorLoop,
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
  /** Pose the composition picked (among equivalent ones), for the actor. */
  pose?: string;
  /** Travel direction while flying, for facing. */
  facing: "left" | "right" | null;
  overlays: WorkOverlay[];
}

/** Where an anchor is, local to the overlay surface. */
function anchorPoint(anchor: Anchor, root: Point, state: MimiCompanionState): Point {
  const width = state.size * 0.7;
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
    const base = anchorPoint(particle.anchor, frame.root, state);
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
    place(
      effect.key,
      "fx",
      spec.shape,
      anchorPoint(spec.anchor, frame.root, state),
      effect.opacity,
    );
  }
  for (const effect of frame.sfx) {
    const spec = effect.atom.spec;
    if (spec.kind !== "sfx") continue;
    const at = anchorPoint(spec.anchor ?? "contact", frame.root, state);
    place(effect.key, "sfx", "word", { x: at.x, y: at.y - 26 }, effect.opacity, effect.atom.word);
  }
  for (const [key, node] of nodes)
    if (!live.has(key)) {
      node.remove();
      nodes.delete(key);
    }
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
}): CompanionMotion & { position(): Point | undefined } {
  const { state } = options;
  const live = useRef(options);
  live.current = options;
  const director = useRef<CompanionDirector | null>(null);
  const frame = useRef<Frame | null>(null);
  const instances = useRef<AtomInstance[]>([]);
  const motion = useRef<Motion | undefined>(undefined);
  const lastPicks = useRef<LastPicks | undefined>(undefined);
  const segmentId = useRef<number>(-1);
  const seen = useRef<{
    id?: string;
    phase?: string;
    at?: Point;
    held?: boolean;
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
    const from = frame.current?.root;
    if (activity.id !== last.id) {
      if (ACTIONS.has(activity.action) && activity.phase === "start")
        d.send({
          type: "op-start",
          id: activity.id,
          action: activity.action as MotionAction,
          target: state.position,
          ...(state.element ? { element: state.element } : {}),
          ...(from ? { from } : {}),
          runId: activity.id.split(":")[0],
        });
      else if (activity.action === "complete" || activity.action === "error")
        d.send({ type: "outcome", outcome: activity.action === "complete" ? "complete" : "error" });
    } else if (
      activity.phase === "start" &&
      last.at &&
      (last.at.x !== state.position.x || last.at.y !== state.position.y)
    ) {
      d.send({
        type: "op-move",
        id: activity.id,
        target: state.position,
        ...(from ? { from } : {}),
      });
    }
    if (activity.phase === "end" && last.phase !== "end" && ACTIONS.has(activity.action))
      d.send({ type: "op-end", id: activity.id });
    const held = !!state.work?.held;
    if (held !== !!last.held) d.send({ type: "hold", held });
    const hidden = !!state.work?.visibility;
    if (hidden !== !!last.hidden) d.send({ type: "visibility", visible: !hidden });
    seen.current = { id: activity.id, phase: activity.phase, at: state.position, held, hidden };
  }, [state]);

  useEffect(() => {
    // No frames, nothing to animate (non-browser test environments).
    if (typeof requestAnimationFrame !== "function" || typeof cancelAnimationFrame !== "function")
      return;
    const loop = new CompositorLoop((now) => {
      const { state, reducedMotion, humanActive, dragging, root, pose, effects } = live.current;
      const d = director.current;
      if (!state || !d) return;
      const segment = d.tick();
      if (segment.id !== segmentId.current) {
        segmentId.current = segment.id;
        const composition = compose(segment, profile.current.value, {
          intensity: state.preferences?.motion ?? "standard",
          reducedMotion,
          lastPicks: lastPicks.current,
        });
        lastPicks.current = composition.picks;
        instances.current = applyComposition(instances.current, composition, segment, now);
        motion.current = pathMotion(
          segment,
          composition,
          frame.current
            ? { position: frame.current.root, velocity: frame.current.velocity }
            : undefined,
        );
        const dx = segment.to.x - segment.from.x;
        setView({
          segment: segment.kind,
          pose: composition.pose?.spec.kind === "pose" ? composition.pose.spec.pose : undefined,
          facing:
            segment.kind === "travel" && Math.abs(dx) > 4 ? (dx < 0 ? "left" : "right") : null,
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
      if (pose.current) pose.current.style.transform = humanActive ? "" : poseTransformCss(next);
      if (effects.current)
        drawEffects(
          effects.current,
          humanActive ? { ...next, particles: [], fx: [], sfx: [] } : next,
          state,
        );
    });
    loop.start();
    return () => loop.stop();
  }, []);

  return { ...view, position: () => (state?.pinned ? state.position : frame.current?.root) };
}
