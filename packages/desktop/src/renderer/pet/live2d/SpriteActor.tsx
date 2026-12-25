import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  COMPANION_SPRITE_BOTTOM,
  companionWidth,
  type MimiCompanionState,
} from "../../../shared/mimi-companion";
import {
  gestureKind,
  GesturePicker,
  lifeMood,
  LIFE_PACE,
  LifeScript,
  performance as performed,
  targetOnLeft,
  type ActingStyle,
  type LifeBeat,
} from "./acting";
import type { CharacterActorProps } from "./character-renderer";
import {
  actSchedule,
  ballFlight,
  cellAt,
  cellStyle,
  lookSector,
  naturalMs,
  runCellMs,
  type ActTempo,
  type BallFlight,
  type SpriteAct,
} from "./sprite-act";
import { spriteCharacter } from "./sprite-characters";

/** A read older than this is no news any more. */
const FRESH_GLANCE_MS = 1_500;

/** What is on stage. A new key starts it from its first drawing. */
interface Stage {
  key: string;
  name: string;
  act: SpriteAct;
  flipped: boolean;
  tempo?: ActTempo;
  flight?: BallFlight;
  /** The operation this gesture belongs to; its contact and its end count for
   * that one, even when the next operation has begun meanwhile. */
  owner?: string;
}

const mirrored = (act: SpriteAct, toLeft: boolean) =>
  act.facing !== undefined && (act.facing === "right") === toLeft;

function travelStage(
  style: ActingStyle,
  /** Carried by the user, unless she is on a trip of her own. */
  carried: CharacterActorProps["moving"],
  trip: CharacterActorProps["trip"],
  /** The user asked to see her run. */
  runs: boolean,
): Stage {
  const toLeft = trip ? trip.toLeft : carried === "left";
  const leaps = !runs && trip && (trip.vertical || trip.curve === "arc" || trip.curve === "hop");
  const name = leaps && style.leap ? style.leap : style.run[toLeft ? "left" : "right"];
  const act = style.acts[name]!;
  const total = naturalMs(act);
  const held = (ms: number) =>
    !trip ? ms : name === style.leap ? (ms / total) * trip.ms : runCellMs(trip.distance, trip.ms);
  return {
    key: `${name}:${trip?.id ?? "carried"}`,
    name,
    act: { ...act, cells: act.cells.map(([row, column, ms]) => [row, column, held(ms)]) },
    flipped: mirrored(act, toLeft),
  };
}

function gestureStage(
  style: ActingStyle,
  name: string,
  state: MimiCompanionState,
  tempo: ActTempo | undefined,
): Stage {
  const { target } = state;
  const { act: requested } = state.activity;
  const act = requested ? performed(style, requested).act : style.acts[name]!;
  const flipped = target !== undefined && mirrored(act, targetOnLeft(state));
  const owner = state.activity.id;
  const stage = { key: `${owner}:${name}`, name, act, flipped, owner };
  if (!act.ball || act.contact === undefined || !target)
    return { ...stage, ...(tempo ? { tempo } : {}) };
  const sheet = act.performer ? style.performer! : style.base;
  const row = act.cells[act.contact]![0];
  const flight = ballFlight(sheet, row, act.ball, state, target, flipped);
  // The ball lands on the beat, so it leaves that much earlier.
  const windUp = act.cells.slice(0, act.contact).reduce((sum, [, , ms]) => sum + ms, 0);
  const contactMs = tempo ? Math.max(45, tempo.contactMs - flight.ms) : windUp;
  return { ...stage, flight, tempo: { ...tempo, contactMs } };
}

/** The drawing of the act that is due now. */
function useCell(
  stage: Stage,
  animated: boolean,
  events: {
    contact(owner: string): void;
    thrown(flight: BallFlight): void;
    done(owner: string): void;
  },
): number {
  const [frame, setFrame] = useState({ key: "", index: 0 });
  const live = useRef({ stage, events });
  live.current = { stage, events };
  useLayoutEffect(() => {
    const { key, act, tempo, flight, owner } = live.current.stage;
    if (!animated || (act.cells.length < 2 && !owner)) return;
    const ends = actSchedule(act, tempo);
    const began = performance.now();
    let next: number | undefined;
    let landing: number | undefined;
    let touched = !owner || act.contact === undefined;
    const draw = () => {
      const { index, leftMs } = cellAt(ends, !!act.loop, performance.now() - began);
      setFrame({ key, index });
      if (!touched && index >= act.contact!) {
        touched = true;
        const contact = () => live.current.events.contact(owner!);
        if (flight) {
          live.current.events.thrown(flight);
          landing = window.setTimeout(contact, flight.ms);
        } else contact();
      }
      if (leftMs !== undefined) next = window.setTimeout(draw, leftMs);
      else if (owner) live.current.events.done(owner);
    };
    draw();
    return () => {
      window.clearTimeout(next);
      window.clearTimeout(landing);
    };
  }, [stage.key, animated]);
  return frame.key === stage.key ? frame.index : 0;
}

/** What she does while no operation has the stage. */
function useLife(
  state: MimiCompanionState,
  style: ActingStyle,
  living: boolean,
): (LifeBeat & { id: number }) | undefined {
  const [beat, setBeat] = useState<LifeBeat & { id: number }>();
  const live = useRef(state);
  live.current = state;
  const count = useRef(0);
  const activityAt = useRef(performance.now());
  const glanceAt = useRef(-Infinity);
  const reacted = useRef(state.glance);
  const { id, phase, action, failed } = state.activity;
  const pace = LIFE_PACE[state.preferences?.motion ?? "standard"];
  const script = useMemo(() => new LifeScript(style, Math.random, pace), [style, pace]);
  useLayoutEffect(() => {
    activityAt.current = performance.now();
    // A run that is over says nothing about what comes next.
    if (action === "idle" || action === "complete" || action === "error")
      glanceAt.current = -Infinity;
  }, [id, phase]);
  useLayoutEffect(() => {
    if (state.glance !== reacted.current) glanceAt.current = performance.now();
  }, [state.glance]);
  useLayoutEffect(() => {
    if (!living || !Object.keys(style.life).length) {
      setBeat(undefined);
      return;
    }
    script.enter();
    let timer: number | undefined;
    const go = () => {
      const current = live.current;
      const now = performance.now();
      const glanced = now - glanceAt.current;
      let mood = lifeMood(current, now - activityAt.current, glanced);
      if (current.glance !== reacted.current) {
        reacted.current = current.glance;
        if ((mood === "between" || mood === "puzzled") && glanced < FRESH_GLANCE_MS)
          mood = "reading";
      }
      const atWork = mood !== "resting" && mood !== "greeting" && mood !== "asleep";
      const point = atWork ? (current.next ?? current.target) : undefined;
      const head = {
        x: current.position.x + companionWidth(current.size) / 2,
        y: current.position.y + current.size * 0.35,
      };
      const next = script.next(mood, point && lookSector(head, point));
      setBeat({ ...next, id: ++count.current });
      timer = window.setTimeout(go, next.ms);
    };
    go();
    return () => window.clearTimeout(timer);
  }, [
    living,
    script,
    id,
    phase,
    failed,
    state.glance,
    state.humanActive,
    state.work?.held,
    state.control?.stopped,
  ]);
  return beat;
}

export function SpriteActor(props: CharacterActorProps) {
  const { state, reducedMotion, moving, cueActive, approaching, trip, tempo } = props;
  const { onReady, onError } = props;
  const callbacks = useRef({ onReady, onError });
  callbacks.current = { onReady, onError };
  const character = spriteCharacter(state.appearance);
  const { atlas, performer, acting: style } = character;
  const animated = (state.enabled || state.preview) && state.visible && !reducedMotion;
  const picker = useRef(new GesturePicker());
  /** The activity whose one-shot gesture is over: life goes on after it. */
  const [played, setPlayed] = useState<string>();
  const kind = cueActive ? gestureKind(state) : undefined;
  const requested = cueActive ? state.activity.act : undefined;
  const gesture = requested
    ? performed(style, requested).name
    : kind && picker.current.pick(style, kind, state.activity.id);
  const traveling = Boolean(moving || trip);
  const performing = !traveling && gesture !== undefined && played !== state.activity.id;
  const beat = useLife(state, style, animated && !traveling && !performing && !approaching);
  const last = useRef<Stage>(undefined);
  const stage: Stage = traveling
    ? travelStage(style, moving, trip, state.activity.act === "run")
    : performing
      ? gestureStage(style, gesture, state, tempo)
      : approaching && last.current
        ? last.current
        : beat
          ? { key: `life:${beat.id}`, name: beat.name, act: beat.act, flipped: false }
          : { key: "stand", name: "stand", act: style.acts[style.stand]!, flipped: false };
  useLayoutEffect(() => {
    last.current = stage;
  });
  const index = useCell(stage, animated, {
    contact: (owner) => props.onContact?.(owner),
    thrown: (flight) => props.onThrow?.(flight),
    done: setPlayed,
  });

  useEffect(() => {
    const image = new Image();
    image.onload = () => callbacks.current.onReady();
    image.onerror = () => callbacks.current.onError(`${character.name} 动画资源加载失败`);
    image.src = atlas;
    // Warm the performer atlas so its first act does not flash.
    if (performer) new Image().src = performer.atlas;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [character, atlas, performer]);

  const { act, flipped, flight } = stage;
  const cell = act.cells[Math.min(index, act.cells.length - 1)]!;
  const clipPath =
    flight && animated && props.onThrow && index >= act.contact!
      ? act.withoutBall?.[index]
      : undefined;
  const performs = Boolean(act.performer && performer);
  const other = performs
    ? { url: atlas, sheet: style.base }
    : performer && { url: performer.atlas, sheet: style.performer! };
  return (
    <>
      <div
        className="mimi-companion__sprite"
        role="img"
        aria-label={`${character.name}，全身动画角色`}
        data-animation={stage.name}
        style={{
          bottom: COMPANION_SPRITE_BOTTOM,
          backgroundImage: `url(${performs ? performer!.atlas : atlas})`,
          ...cellStyle(performs ? style.performer! : style.base, cell, flipped),
          ...(clipPath ? { clipPath } : {}),
        }}
      />
      {/* An atlas is decoded when it is first painted, which would freeze her in
          the middle of a move. The one not in use stays on stage as a dot. */}
      {other && (
        <div
          className="mimi-companion__sprite mimi-companion__sprite--waiting"
          aria-hidden="true"
          style={{
            bottom: COMPANION_SPRITE_BOTTOM,
            backgroundImage: `url(${other.url})`,
            ...cellStyle(other.sheet, [0, 0, 0], false),
          }}
        />
      )}
    </>
  );
}
