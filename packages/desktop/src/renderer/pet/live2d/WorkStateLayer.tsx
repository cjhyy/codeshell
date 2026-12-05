import React from "react";
import type { MimiCompanionRect, MimiCompanionState } from "../../../shared/mimi-companion";
import { useT } from "../../i18n";

/** Interaction-state overlays a composition may add on top of the base ones. */
export type WorkOverlayKind =
  | "outline"
  | "pill"
  | "lock-on"
  | "focus-glow"
  | "ripple"
  | "press"
  | "shimmer"
  | "scan"
  | "scroll-trail"
  | "check"
  | "shake-red"
  | "card";

export interface WorkOverlay {
  id: string;
  kind: WorkOverlayKind;
  rect?: MimiCompanionRect;
  point?: { x: number; y: number };
  tone?: "work" | "wait" | "done" | "error";
  /** Pill/card text, already localized. Never UI content of the target app. */
  text?: string;
}

const ELEMENT_ACTIONS = new Set(["click", "type", "key", "scroll", "drag"]);

/** The base work state every character shows (design §8, D2/D3): pure, so it
 * is tested without a DOM. Element-level effects only while their operation
 * is current; a steady window cue while input is held; nothing on a window out of
 * sight, where a background card takes over. */
export function baseWorkOverlays(
  state: Pick<MimiCompanionState, "stage" | "work" | "activity" | "target" | "visible">,
  label: (key: "held" | "background") => string,
  options: { highlights?: boolean; approaching?: boolean } = {},
): WorkOverlay[] {
  const work = state.work;
  const { activity } = state;
  const running = activity.action !== "idle" || !!work?.held;
  if (work?.visibility) {
    return [
      {
        id: "card",
        kind: "card",
        tone: "work",
        text: label("background"),
      },
    ];
  }
  if (options.highlights === false || !running) return [];
  const overlays: WorkOverlay[] = [];
  const tone = work?.held
    ? "wait"
    : activity.action === "error"
      ? "error"
      : activity.action === "complete"
        ? "done"
        : "work";
  const frame = state.stage?.window;
  if (work?.held) {
    if (frame) {
      overlays.push({ id: "outline", kind: "outline", rect: frame, tone });
      overlays.push({ id: "held", kind: "pill", rect: frame, tone, text: label("held") });
    }
    return overlays;
  }
  const element = state.stage?.element;
  const live = activity.phase === "start" && ELEMENT_ACTIONS.has(activity.action);
  if (element && live) {
    overlays.push({ id: `lock-${activity.id}`, kind: "lock-on", rect: element, tone });
    if (activity.action === "type")
      overlays.push({ id: `focus-${activity.id}`, kind: "focus-glow", rect: element, tone });
  }
  if (live && !options.approaching && activity.action === "click" && state.target)
    overlays.push({ id: `ripple-${activity.id}`, kind: "ripple", point: state.target, tone });
  if (activity.action === "complete" && frame)
    overlays.push({ id: "check", kind: "check", rect: frame, tone: "done" });
  return overlays;
}

function box(rect: MimiCompanionRect): React.CSSProperties {
  return {
    transform: `translate3d(${rect.x}px, ${rect.y}px, 0)`,
    width: rect.width,
    height: rect.height,
  };
}

/** Draws overlays with transform/opacity only; never intercepts the pointer. */
export function WorkStateLayer(props: {
  state: MimiCompanionState;
  lockRef?: React.Ref<HTMLDivElement>;
  extra?: readonly WorkOverlay[];
  highlights?: boolean;
  approaching?: boolean;
}) {
  const { t } = useT();
  const label = (key: "held" | "background") =>
    t(key === "held" ? "pet.companion.heldForUser" : "pet.companion.windowOutOfSight");
  const overlays = [
    ...baseWorkOverlays(props.state, label, {
      highlights: props.highlights,
      approaching: props.approaching,
    }),
    ...(props.highlights === false ? [] : (props.extra ?? [])),
  ];
  if (!overlays.length) return null;
  return (
    <div className="mimi-work" aria-hidden="true">
      {overlays.map((overlay) => (
        <div
          key={overlay.id}
          className={`mimi-work__${overlay.kind}`}
          ref={overlay.kind === "lock-on" ? props.lockRef : undefined}
          data-activity-id={overlay.kind === "lock-on" ? props.state.activity.id : undefined}
          data-tone={overlay.tone}
          style={
            overlay.rect
              ? box(overlay.rect)
              : overlay.point
                ? { transform: `translate3d(${overlay.point.x}px, ${overlay.point.y}px, 0)` }
                : undefined
          }
        >
          {overlay.kind === "lock-on" && (
            <>
              <i data-corner="tl" />
              <i data-corner="tr" />
              <i data-corner="bl" />
              <i data-corner="br" />
            </>
          )}
          {overlay.text && <span>{overlay.text}</span>}
        </div>
      ))}
    </div>
  );
}
