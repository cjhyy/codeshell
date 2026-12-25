import React, { useEffect, useRef, useState, type RefObject } from "react";
import { LIFE_PACE } from "./acting";
import type { CharacterActorProps } from "./character-renderer";
import {
  poseBehavior,
  poseCovers,
  poseFacesLeft,
  poseHitClipPath,
  poseLayout,
  posePick,
} from "./pose-library";
import { spriteCharacter } from "./sprite-characters";
import { SpriteActor } from "./SpriteActor";

/** Contact lands a beat after the pose appears, like a hit frame. */
const CONTACT_MS = 140;
const SFX_MS = 650;
/** At rest, a behavior pose this often, held for `IDLE_HOLD_MS`. */
const IDLE_GAP_MS = [5_000, 12_000] as const;
const IDLE_HOLD_MS = 3_600;
/** The pointer has to rest on her this long before she reacts. */
const HOVER_DWELL_MS = 450;

/**
 * The character's own behavior on top of the shared moments: an idle flourish
 * now and then while she stands at rest, and a reaction while the pointer
 * rests on her. Neither runs while she works, travels or with reduced motion.
 *
 * A pose change must not step out from under the pointer: that would end the
 * hover, bring the old pose back, and start over. So while a human is on her she
 * keeps the pose they arrived on (`base`), reacts only where the reaction is
 * under the pointer too, and returns to `base` when the pointer leaves it.
 */
function useBehaviorPose(
  props: CharacterActorProps,
  resting: boolean,
  stage: RefObject<HTMLDivElement | null>,
): { pose?: string; base?: string; hovering: boolean } {
  const { state, reducedMotion } = props;
  const library = spriteCharacter(state.appearance).poses?.library;
  const [idle, setIdle] = useState<string>();
  const [hover, setHover] = useState<string>();
  const hasIdle = Boolean(library?.behaviors?.idle?.length);
  const hasHover = Boolean(library?.behaviors?.hover?.length);
  const pace = LIFE_PACE[state.preferences?.motion ?? "standard"];

  useEffect(() => {
    setIdle(undefined);
    if (!library || !hasIdle || !resting || reducedMotion) return;
    let timer: number;
    const schedule = () => {
      const [min, max] = IDLE_GAP_MS;
      timer = window.setTimeout(
        () => {
          setIdle(poseBehavior(library, "idle", Math.random() * 1e6));
          timer = window.setTimeout(() => {
            setIdle(undefined);
            schedule();
          }, IDLE_HOLD_MS);
        },
        (min + Math.random() * (max - min)) * pace,
      );
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [library, hasIdle, resting, reducedMotion, pace]);

  const hovering = resting && Boolean(state.humanActive);
  const arrivedOn = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!hovering) arrivedOn.current = idle;
  }, [hovering, idle]);
  const base = hovering ? arrivedOn.current : idle;

  const pointer = useRef<{ x: number; y: number } | undefined>(undefined);
  /** An unknown pointer position is under no pose. */
  const underPointer = (name = "stand"): boolean => {
    const at = pointer.current;
    const box = stage.current?.getBoundingClientRect();
    const pose = library?.poses[name];
    if (!at || !box || !library || !pose) return false;
    const layout = poseLayout(library, pose, state, poseFacesLeft(state, null));
    return poseCovers(pose, layout, state.size, { x: at.x - box.left, y: at.y - box.top });
  };
  const current = useRef({ underPointer, hover, base });
  current.current = { underPointer, hover, base };
  useEffect(() => {
    // Electron forwards moves even while clicks pass through to the app below.
    const move = (event: MouseEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      const { hover, underPointer } = current.current;
      if (hover && !underPointer(hover)) setHover(undefined);
    };
    window.addEventListener("mousemove", move);
    return () => window.removeEventListener("mousemove", move);
  }, []);
  useEffect(() => {
    setHover(undefined);
    if (!library || !hasHover || !hovering || reducedMotion) return;
    const timer = window.setTimeout(() => {
      const { underPointer, base } = current.current;
      const reaction = poseBehavior(library, "hover", Math.random() * 1e6);
      if (underPointer(base) && underPointer(reaction)) setHover(reaction);
    }, HOVER_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [library, hasHover, hovering, reducedMotion]);

  return { pose: hover ?? base, base, hovering };
}

/** The drawn figure as a pointer target over its image box. */
function PoseOutline({ clipPath, active }: { clipPath: string; active: boolean }) {
  return (
    <span className="mimi-pose-hit" data-hit={active || undefined} style={{ clipPath }}>
      <svg
        aria-hidden="true"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        width="100%"
        height="100%"
        style={{ display: "block", pointerEvents: "none" }}
      />
    </span>
  );
}

/**
 * Key-pose actor: one large illustration per moment, popped in on change and
 * held, with a contact beat and a sound-effect word. A moment the library has
 * no pose for falls back to the character's base atlas.
 */
/** Gestures that all mean "press this control". */
const PRESS_POSES = new Set(["kick", "stomp", "point"]);

export function PoseActor(props: CharacterActorProps) {
  const { state, reducedMotion, moving, cueActive, onReady, onError, onContact } = props;
  const character = spriteCharacter(state.appearance);
  const poses = character.poses;
  const rule = poses && posePick(poses.library, state, cueActive, moving);
  // The composer may swap one "press" gesture for an equivalent one; it never
  // changes what kind of gesture the situation calls for.
  const picked =
    cueActive &&
    rule &&
    props.pose &&
    state.perch !== "on-field" &&
    PRESS_POSES.has(rule) &&
    PRESS_POSES.has(props.pose) &&
    poses?.library.poses[props.pose]
      ? props.pose
      : rule;
  // Her own flourishes replace only the plain standing pose.
  const stage = useRef<HTMLDivElement>(null);
  const {
    pose: behavior,
    base,
    hovering,
  } = useBehaviorPose(
    props,
    state.visible &&
      Boolean(state.enabled || state.preview) &&
      !cueActive &&
      !moving &&
      picked === "stand",
    stage,
  );
  const name = behavior ?? picked;
  const pose = name ? poses?.library.poses[name] : undefined;
  const [sfx, setSfx] = useState<{ id: string; text: string } | null>(null);
  const callbacks = useRef({ onReady, onError, onContact });
  callbacks.current = { onReady, onError, onContact };
  // A new pose, or the same pose for a new action, is a new beat.
  const beat = `${name ?? "sprite"}:${cueActive ? state.activity.id : "rest"}`;
  const owner = useRef(state.activity.id);
  owner.current = state.activity.id;

  useEffect(() => {
    if (!poses) return;
    const urls = Object.values(poses.urls).filter((url): url is string => Boolean(url));
    let pending = urls.length;
    let failed = false;
    const images = urls.map((url) => {
      const image = new Image();
      image.onload = () => {
        // Else it is decoded at its first appearance, in the middle of a move.
        void image.decode?.().catch(() => {});
        if (--pending === 0 && !failed) callbacks.current.onReady();
      };
      image.onerror = () => {
        if (failed) return;
        failed = true;
        callbacks.current.onError(`${character.name} 姿势资源加载失败`);
      };
      image.src = url;
      return image;
    });
    return () => {
      for (const image of images) image.onload = image.onerror = null;
    };
  }, [poses, character.name]);

  useEffect(() => {
    setSfx(null);
    if (!pose || !(cueActive || behavior) || !pose.sfx) return;
    const text = pose.sfx;
    const id = beat;
    const contact = window.setTimeout(
      () => {
        callbacks.current.onContact?.(owner.current);
        setSfx({ id, text });
      },
      reducedMotion ? 0 : CONTACT_MS,
    );
    const clear = window.setTimeout(() => setSfx(null), CONTACT_MS + SFX_MS);
    return () => {
      window.clearTimeout(contact);
      window.clearTimeout(clear);
    };
  }, [beat, pose, cueActive, behavior, reducedMotion]);

  if (!poses || !name || !pose) return <SpriteActor {...props} />;
  const striking = cueActive && state.activity.action === "click";
  const layout = poseLayout(poses.library, pose, state, poseFacesLeft(state, moving), striking);
  const outline = poseHitClipPath(pose);
  // The pose the pointer arrived on, without the arrival and breathing motion,
  // so neither those nor her reaction can take the ground from under it.
  const held = hovering ? poses.library.poses[base ?? "stand"] : undefined;
  const heldOutline = held && poseHitClipPath(held);
  const heldLayout =
    held && poseLayout(poses.library, held, state, poseFacesLeft(state, moving), false);
  const typing =
    !moving && cueActive && (state.activity.action === "type" || state.activity.action === "key");
  return (
    <div
      ref={stage}
      className="mimi-pose-stage"
      role="img"
      aria-label={`${character.name}，全身动画角色`}
      data-animation={name}
    >
      {heldOutline && heldLayout && (
        <div
          className="mimi-pose-body"
          style={
            {
              width: heldLayout.width,
              height: heldLayout.height,
              left: heldLayout.left,
              bottom: heldLayout.bottom,
              "--mimi-pose-flip": heldLayout.flip ? -1 : 1,
            } as React.CSSProperties
          }
        >
          <PoseOutline clipPath={heldOutline} active />
        </div>
      )}
      <div
        className={`mimi-pose-body${reducedMotion ? "" : ` mimi-pose-motion--${name}`}`}
        data-working={cueActive || undefined}
        data-typing={typing || undefined}
        // Without an outline the whole image rectangle is the character you
        // hover, click and drag, at rest only: while acting a rectangle would
        // cover real controls around her.
        data-hit={(!outline && !cueActive && !moving) || undefined}
        style={
          {
            width: layout.width,
            height: layout.height,
            left: layout.left,
            bottom: layout.bottom,
            transformOrigin: layout.origin,
            // Breathing would move her edge back and forth across the pointer.
            animationPlayState: hovering ? "paused" : undefined,
            "--mimi-pose-flip": layout.flip ? -1 : 1,
          } as React.CSSProperties
        }
      >
        <div
          key={reducedMotion ? name : beat}
          className={`mimi-pose-image${reducedMotion ? "" : " mimi-pose-image--pop"}`}
          style={{ transformOrigin: layout.origin }}
        >
          <img className="mimi-pose" src={poses.urls[name]} alt="" draggable={false} />
          {outline && (
            // Share the image's arrival transform. A strike leaves the
            // control underneath the pose available to the pointer.
            <PoseOutline clipPath={outline} active={!striking} />
          )}
        </div>
      </div>
      {typing && state.perch === "on-field" && (
        // A small keyboard that stays under the hands. The stage already
        // shows the click location and the field's own text progress.
        <span
          className="mimi-typing"
          aria-hidden="true"
          style={{
            left: layout.left + layout.width * 0.5,
            bottom: layout.bottom + layout.height * 0.35,
            width: layout.width * 0.52,
            height: layout.height * 0.075,
          }}
        >
          {Array.from({ length: 12 }, (_, index) => (
            <i key={index} style={{ animationDelay: `${-index * 83}ms` }} />
          ))}
        </span>
      )}
      {sfx?.id === beat && (
        <span
          className="mimi-sfx"
          style={{
            left: layout.left + layout.width * 0.55,
            bottom: layout.bottom + layout.height * 0.7,
          }}
        >
          {sfx.text}
        </span>
      )}
    </div>
  );
}
