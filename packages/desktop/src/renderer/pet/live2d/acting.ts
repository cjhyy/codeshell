/** What a sprite character does on stage: which gesture belongs to an
 * operation, and how the character passes the time between them. Pure. */
import { companionWidth, type MimiCompanionState } from "../../../shared/mimi-companion";
import { hashString, seededRandom } from "./companion-composer";
import { naturalMs, type SpriteAct, type SpriteSheet } from "./sprite-act";

/** The kinds of gesture work calls for. */
export const GESTURE_KINDS = [
  "click",
  /** A link, a menu or a list row. */
  "pick",
  /** Into a text field. */
  "field",
  /** A click out of arm's reach: something has to fly there. */
  "far",
  "type",
  "key",
  "scroll",
  "drag",
  /** At work with nothing to stand at. */
  "working",
  /** Pointing something out, without touching it. */
  "show",
  "read",
  "complete",
  "error",
] as const;
export type GestureKind = (typeof GESTURE_KINDS)[number];

export type LifeMood =
  /** A run is on and the model is thinking. */
  | "between"
  /** A window or the screen was just read. */
  | "reading"
  /** A step failed. */
  | "puzzled"
  /** The user is working in the window; the input waits. */
  | "waiting"
  | "greeting"
  | "resting"
  | "asleep";

export interface LifeChoice {
  act: string;
  weight?: number;
  /** Played this many times in a row, at least and at most. */
  times?: readonly [number, number];
}

/** A character's repertoire. Data only; see character-acting. */
export interface ActingStyle {
  base: SpriteSheet;
  performer?: SpriteSheet;
  /** A ball drawn alone in the base atlas: its cell, middle and width. */
  ball?: { row: number; column: number; x: number; y: number; size: number };
  /** The typing act shows a keyboard of its own. */
  keyboard?: true;
  acts: Record<string, SpriteAct>;
  /** Standing at ease. */
  stand: string;
  /** Standing and looking, one cell for each direction of `lookSector`. */
  look?: ReadonlyArray<readonly [row: number, column: number]>;
  run: { left: string; right: string };
  /** For trips through the air. */
  leap?: string;
  gestures: Partial<Record<GestureKind, readonly string[]>>;
  life: Partial<Record<LifeMood, readonly LifeChoice[]>>;
}

/** Farther than this from the character's box, a paw does not reach. */
const ARM_LENGTH = 48;
/** Without another operation for this long, the run is over or stuck. */
const RUN_QUIET_MS = 45_000;
const ASLEEP_AFTER_MS = 240_000;
const PAUSE_MS: Record<LifeMood, readonly [number, number]> = {
  between: [350, 900],
  reading: [350, 900],
  puzzled: [500, 1_100],
  waiting: [900, 2_200],
  greeting: [1_200, 2_400],
  resting: [12_000, 28_000],
  asleep: [300, 300],
};

export function gestureKind(state: MimiCompanionState): GestureKind | undefined {
  const { target, element, position, size } = state;
  switch (state.activity.action) {
    case "click": {
      if (target) {
        const right = position.x + companionWidth(size);
        const dx = Math.max(position.x - target.x, 0, target.x - right);
        const dy = Math.max(position.y - target.y, 0, target.y - position.y - size);
        if (Math.hypot(dx, dy) > ARM_LENGTH) return "far";
      }
      if (element === "text") return "field";
      return element === "link" || element === "menu" || element === "list" ? "pick" : "click";
    }
    case "type":
    case "key":
    case "scroll":
    case "drag":
    case "complete":
    case "error":
      return state.activity.action;
    case "observe":
      return "read";
    case "working":
      return target ? "show" : "working";
    default:
      return undefined;
  }
}

/** True when the target is left of the character's centre. */
export function targetOnLeft({ target, position, size }: MimiCompanionState): boolean {
  return target !== undefined && target.x < position.x + companionWidth(size) / 2;
}

/** Picks one of the equivalent gestures: steady for an activity, and never the
 * one of them that was seen last, whatever came in between. */
export class GesturePicker {
  private current?: { id: string; name: string };
  /** Latest first. */
  private seen: string[] = [];

  pick(style: ActingStyle, kind: GestureKind, id: string): string | undefined {
    const names = style.gestures[kind] ?? [];
    if (this.current?.id === id && names.includes(this.current.name)) return this.current.name;
    const last = this.seen.find((name) => names.includes(name));
    const choices = names.length > 1 ? names.filter((name) => name !== last) : names;
    const name = choices[Math.floor(seededRandom(hashString(id))() * choices.length)];
    if (!name) return;
    this.current = { id, name };
    this.seen = [name, ...this.seen.filter((other) => other !== name)];
    return name;
  }
}

/** `quietMs`: since the last operation changed; `glanceMs`: since the last
 * read, which shows that a run is on even without an operation. */
export function lifeMood(
  state: MimiCompanionState,
  quietMs: number,
  glanceMs = Infinity,
): LifeMood {
  const { action, failed } = state.activity;
  if (state.humanActive) return "greeting";
  if (!state.control?.stopped) {
    const running = !["idle", "complete", "error"].includes(action);
    if (running && state.work?.held) return "waiting";
    if (running && quietMs < RUN_QUIET_MS) return failed ? "puzzled" : "between";
    if (glanceMs < RUN_QUIET_MS) return "between";
  }
  return Math.min(quietMs, glanceMs) < ASLEEP_AFTER_MS ? "resting" : "asleep";
}

/** A reaction comes at once and only once; this is how life goes on after it. */
const AFTER: Partial<Record<LifeMood, LifeMood>> = {
  reading: "between",
  puzzled: "between",
  greeting: "resting",
};
/** Settings → animation intensity: how long she stands between two acts. */
export const LIFE_PACE = { light: 4, standard: 1, rich: 0.5 } as const;
/** The pointer has to rest on her this long before she reacts. */
const GREETING_DWELL_MS = 450;

export interface LifeBeat {
  name: string;
  act: SpriteAct;
  ms: number;
}

/** One thing after another while no operation has the stage: she stands and
 * looks, does something, and stands again. */
export class LifeScript {
  private lastAct?: string;
  private standing = false;
  private fresh = true;
  private dwelt = false;

  constructor(
    private readonly style: ActingStyle,
    private readonly random: () => number = Math.random,
    private readonly pace = 1,
  ) {}

  /** Something happened: what comes next is a reaction to it. */
  enter(): void {
    this.fresh = true;
    this.dwelt = false;
    this.standing = false;
  }

  next(mood: LifeMood, toward?: number): LifeBeat {
    if (mood === "greeting" && this.fresh && !this.dwelt) {
      this.dwelt = true;
      return { ...this.stand(mood), ms: GREETING_DWELL_MS };
    }
    const reaction = this.fresh && AFTER[mood] !== undefined;
    const current = reaction ? mood : (AFTER[mood] ?? mood);
    const choices = this.style.life[current];
    this.fresh = false;
    if (choices?.length && (reaction || this.standing || current === "asleep")) {
      this.standing = false;
      return this.perform(choices);
    }
    this.standing = true;
    return this.stand(current, toward);
  }

  private perform(choices: readonly LifeChoice[]): LifeBeat {
    const others = choices.filter(({ act }) => act !== this.lastAct);
    const open = others.length ? others : choices;
    let left = this.random() * open.reduce((sum, { weight = 1 }) => sum + weight, 0);
    const choice = open.find(({ weight = 1 }) => (left -= weight) < 0) ?? open.at(-1)!;
    const act = this.style.acts[choice.act]!;
    const [least, most] = choice.times ?? [1, 1];
    const times = least + Math.floor(this.random() * (most - least + 1));
    this.lastAct = choice.act;
    return {
      name: choice.act,
      act: times > 1 ? { ...act, loop: true } : act,
      ms: naturalMs(act) * times,
    };
  }

  private stand(mood: LifeMood, toward?: number): LifeBeat {
    const [least, most] = PAUSE_MS[mood];
    const ms = Math.round((least + this.random() * (most - least)) * this.pace);
    const cell = toward === undefined ? undefined : this.style.look?.[toward];
    return cell
      ? { name: "look", act: { cells: [[cell[0], cell[1], ms]] }, ms }
      : { name: "stand", act: this.style.acts[this.style.stand]!, ms };
  }
}
