import React, { useEffect, useRef, useState } from "react";
import type { CharacterActorProps } from "./character-renderer";
import { poseHitClipPath, poseBehavior, poseFacesLeft, poseLayout, posePick } from "./pose-library";
import { spriteCharacter } from "./sprite-characters";
import { SpriteActor } from "./SpriteActor";

/** Contact lands a beat after the pose appears, like a hit frame. */
const CONTACT_MS = 140;
const SFX_MS = 650;
/** At rest, a behavior pose every 12–28 s, held this long. */
const IDLE_GAP_MS = [12_000, 28_000] as const;
const IDLE_HOLD_MS = 3_600;
/** The pointer has to rest on her this long before she reacts. */
const HOVER_DWELL_MS = 450;

/**
 * The character's own behavior on top of the shared moments: an idle flourish
 * now and then while she stands at rest, and a reaction while the pointer
 * rests on her. Neither runs while she works, travels or with reduced motion.
 */
function useBehaviorPose(props: CharacterActorProps, resting: boolean): string | undefined {
  const { state, reducedMotion } = props;
  const library = spriteCharacter(state.appearance).poses?.library;
  const [idle, setIdle] = useState<string>();
  const [hover, setHover] = useState<string>();
  const hasIdle = Boolean(library?.behaviors?.idle?.length);
  const hasHover = Boolean(library?.behaviors?.hover?.length);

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
        min + Math.random() * (max - min),
      );
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [library, hasIdle, resting, reducedMotion]);

  const hovering = resting && Boolean(state.humanActive);
  useEffect(() => {
    setHover(undefined);
    if (!library || !hasHover || !hovering || reducedMotion) return;
    const timer = window.setTimeout(
      () => setHover(poseBehavior(library, "hover", Math.random() * 1e6)),
      HOVER_DWELL_MS,
    );
    return () => window.clearTimeout(timer);
  }, [library, hasHover, hovering, reducedMotion]);

  return hover ?? idle;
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
  const behavior = useBehaviorPose(
    props,
    state.visible &&
      Boolean(state.enabled || state.preview) &&
      !cueActive &&
      !moving &&
      picked === "stand",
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
  const typing =
    !moving && cueActive && (state.activity.action === "type" || state.activity.action === "key");
  return (
    <div
      className="mimi-pose-stage"
      role="img"
      aria-label={`${character.name}，全身动画角色`}
      data-animation={name}
    >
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
            <span
              className="mimi-pose-hit"
              data-hit={!striking || undefined}
              style={{ clipPath: outline }}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                width="100%"
                height="100%"
                style={{ display: "block", pointerEvents: "none" }}
              />
            </span>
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
