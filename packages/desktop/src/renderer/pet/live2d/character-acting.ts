import type { ActingStyle } from "./acting";
import { BUNDLED_PACK } from "./bundled-pack";
import { packActs } from "./character-pack";
import type { SpriteAct, SpriteCell } from "./sprite-act";

/** `row` played column by column, each drawing held for `ms`. */
const row = (index: number, columns: readonly number[], ms: number): SpriteCell[] =>
  columns.map((column) => [index, column, ms]);
const all = (count: number) => Array.from({ length: count }, (_, column) => column);

/** The rows every hatch-pet base atlas has. */
const RUNS = {
  "run-right": { cells: row(1, all(8), 100), loop: true },
  "run-left": { cells: row(2, all(8), 100), loop: true },
} satisfies Record<string, SpriteAct>;

/** A character with nothing but its base atlas. */
export const BASE_ACTING: ActingStyle = {
  base: { columns: 8, rows: 11, feetY: 203 },
  acts: {
    ...RUNS,
    stand: { cells: [[0, 0, 1_000]] },
    waving: { cells: row(3, all(4), 100) },
    typing: { cells: row(3, [0, 1, 2, 1], 260), loop: true },
    jumping: { cells: row(4, all(5), 100) },
    failed: { cells: row(5, all(8), 100) },
    running: { cells: row(7, all(6), 100) },
    review: { cells: row(8, all(6), 100) },
  },
  stand: "stand",
  run: { left: "run-left", right: "run-right" },
  gestures: {
    click: ["waving"],
    pick: ["waving"],
    field: ["typing"],
    far: ["waving"],
    type: ["typing"],
    key: ["typing"],
    scroll: ["running"],
    drag: ["running"],
    working: ["running"],
    show: ["running"],
    read: ["review"],
    complete: ["jumping"],
    error: ["failed"],
  },
  performances: {
    dance: ["waving", "jumping"],
    cheer: ["jumping", "waving"],
    wave: ["waving"],
    think: ["review"],
    kick: ["jumping"],
    sleep: ["failed"],
  },
  life: {},
};

/** iKun plays basketball at everything: the ball does the clicking. */
export const IKUN_ACTING: ActingStyle = {
  base: {
    columns: 8,
    rows: 11,
    feetY: 198,
    // Measured on the face, which every row draws at its own size.
    drawn: {
      0: { scale: 1.04 },
      1: { scale: 1.12 },
      2: { scale: 1.12 },
      3: { scale: 0.97 },
      4: { scale: 1.18 },
      5: { scale: 0.96 },
      6: { scale: 0.96 },
      8: { scale: 0.96 },
      9: { scale: 0.97 },
      10: { scale: 0.97 },
    },
  },
  performer: {
    columns: 4,
    rows: 6,
    feetY: 198,
    drawn: {
      0: { scale: 0.95 },
      1: { scale: 1.12 },
      2: { scale: 0.98 },
      3: { scale: 1.02 },
      4: { scale: 1.04 },
      5: { scale: 1.08 },
    },
  },
  ball: { row: 4, column: 2, x: 147, y: 32, size: 38 },
  keyboard: true,
  acts: {
    "run-right": { cells: row(1, all(4), 100), loop: true },
    "run-left": { cells: row(2, all(4), 100), loop: true },
    stand: { cells: [[0, 0, 1_000]] },
    leap: {
      cells: [
        [4, 0, 60],
        [4, 1, 240],
        [4, 3, 60],
      ],
      facing: "right",
    },
    kick: {
      performer: true,
      cells: [
        [1, 0, 90],
        [1, 1, 80],
        [1, 2, 120],
        [1, 3, 190],
      ],
      contact: 2,
      facing: "right",
      ball: { x: 170, y: 120 },
      withoutBall: { 2: "inset(0 20% 0 0)", 3: "inset(0 24% 0 0)" },
    },
    shoot: {
      cells: [
        [4, 0, 100],
        [4, 1, 100],
        [4, 2, 240],
        [4, 3, 90],
      ],
      contact: 2,
      facing: "right",
      ball: { x: 147, y: 32 },
      withoutBall: { 2: "polygon(0 0, 66% 0, 66% 24%, 100% 24%, 100% 100%, 0 100%)" },
    },
    // Leans on a big red button.
    press: {
      performer: true,
      cells: [
        [2, 0, 90],
        [2, 1, 80],
        [2, 2, 170],
        [2, 3, 130],
      ],
      contact: 2,
      facing: "right",
    },
    typing: { performer: true, cells: row(0, all(4), 85), loop: true },
    balance: { performer: true, cells: row(3, all(4), 150), loop: true },
    pull: { performer: true, cells: row(4, all(4), 130), loop: true },
    point: {
      cells: [
        [6, 0, 60],
        [10, 0, 420],
      ],
      contact: 1,
      facing: "left",
    },
    dribble: {
      cells: [
        [0, 0, 120],
        [0, 1, 75],
        [0, 2, 90],
        [0, 5, 75],
        [0, 3, 120],
        [0, 1, 75],
        [0, 4, 90],
        [0, 5, 75],
      ],
    },
    think: {
      cells: [
        [6, 1, 420],
        [6, 2, 560],
        [6, 1, 320],
        [6, 2, 420],
      ],
    },
    groove: {
      cells: [
        [6, 3, 190],
        [6, 0, 170],
      ],
    },
    scout: {
      cells: [
        [3, 0, 120],
        [3, 2, 760],
        [3, 0, 140],
      ],
    },
    wave: {
      cells: [
        [3, 1, 170],
        [3, 3, 200],
        [3, 1, 170],
        [3, 3, 320],
      ],
    },
    "look-about": {
      cells: [
        [9, 0, 620],
        [9, 4, 260],
        [9, 6, 420],
        [0, 0, 200],
      ],
    },
    read: {
      cells: [
        [8, 0, 130],
        [8, 1, 170],
        [8, 2, 340],
        [8, 3, 340],
        [8, 2, 260],
        [8, 5, 160],
      ],
    },
    wonder: {
      cells: [
        [5, 0, 460],
        [6, 1, 420],
        [6, 2, 520],
      ],
    },
    celebrate: {
      cells: [
        [4, 0, 130],
        [4, 1, 130],
        [4, 2, 260],
        [4, 3, 130],
        [3, 1, 170],
        [3, 3, 200],
        [3, 1, 170],
        [3, 3, 410],
      ],
    },
    weep: {
      cells: [
        [5, 0, 360],
        [5, 2, 420],
        [5, 4, 420],
        [5, 6, 600],
      ],
    },
    nap: {
      performer: true,
      cells: [
        [5, 0, 900],
        [5, 1, 900],
        [5, 2, 900],
        [5, 3, 1_400],
      ],
      loop: true,
    },
  },
  stand: "stand",
  nap: "nap",
  look: [
    [9, 0],
    [9, 2],
    [9, 4],
    [9, 6],
    [10, 0],
    [10, 2],
    [10, 4],
    [10, 6],
  ],
  run: { left: "run-left", right: "run-right" },
  leap: "leap",
  gestures: {
    click: ["kick", "press", "shoot"],
    pick: ["press", "kick", "shoot"],
    field: ["press", "kick", "shoot"],
    far: ["kick", "shoot"],
    type: ["typing"],
    key: ["press", "typing"],
    scroll: ["balance"],
    drag: ["pull"],
    working: ["dribble"],
    show: ["point", "scout"],
    read: ["read"],
    complete: ["celebrate"],
    error: ["weep"],
  },
  performances: {
    dribble: ["dribble"],
    shoot: ["dribble", "shoot", "wave"],
    kick: ["kick", "kick", "balance"],
    dance: ["groove", "groove", "wave", "groove", "scout"],
    run: ["dribble"],
    wave: ["wave"],
    cheer: ["celebrate"],
    think: ["think"],
    sleep: ["nap"],
  },
  life: {
    between: [
      { act: "dribble", weight: 3, times: [2, 3] },
      { act: "think", weight: 2 },
      { act: "groove", weight: 2, times: [3, 5] },
      { act: "scout" },
    ],
    reading: [{ act: "read" }],
    puzzled: [{ act: "wonder" }],
    waiting: [{ act: "groove", weight: 2, times: [3, 4] }, { act: "think" }, { act: "dribble" }],
    greeting: [{ act: "wave" }],
    resting: [
      { act: "dribble", weight: 3, times: [4, 8] },
      { act: "groove", weight: 2, times: [5, 9] },
      { act: "look-about", weight: 2 },
      { act: "balance", times: [4, 7] },
      { act: "shoot", times: [2, 3] },
      { act: "wave", times: [2, 3] },
    ],
  },
};

const performer = packActs(BUNDLED_PACK);

/** Mimi, the papillon. */
export const MIMI_ACTING: ActingStyle = {
  base: BASE_ACTING.base,
  performer: performer.sheet,
  acts: {
    ...RUNS,
    ...performer.acts,
    stand: { cells: row(0, all(7), 220), loop: true },
    leap: {
      cells: [
        [4, 0, 50],
        [4, 1, 70],
        [4, 2, 120],
        [4, 3, 70],
        [4, 4, 50],
      ],
    },
    paw: {
      cells: [
        [3, 0, 70],
        [3, 1, 110],
        [3, 2, 150],
        [3, 1, 90],
      ],
      contact: 2,
      facing: "left",
    },
    tilt: {
      cells: [
        [6, 0, 140],
        [6, 1, 820],
        [6, 0, 160],
      ],
    },
    beg: {
      cells: [
        [6, 4, 240],
        [6, 2, 720],
        [6, 4, 240],
      ],
    },
    bow: {
      cells: [
        [6, 3, 200],
        [6, 5, 160],
      ],
    },
    ponder: {
      cells: [
        [8, 0, 160],
        [8, 2, 640],
        [8, 3, 220],
        [8, 2, 420],
      ],
    },
    read: {
      cells: [
        [8, 0, 140],
        [8, 2, 380],
        [8, 4, 300],
        [8, 5, 420],
      ],
    },
    wave: {
      cells: [
        [3, 1, 150],
        [3, 2, 150],
      ],
    },
    tug: { cells: row(7, all(6), 110), loop: true },
    wonder: {
      cells: [
        [6, 1, 520],
        [8, 2, 520],
      ],
    },
    celebrate: { cells: [...row(4, all(5), 110), ...row(4, all(5), 110), [6, 2, 500]] },
    weep: {
      cells: [
        [5, 0, 300],
        [5, 1, 520],
        [5, 6, 480],
        [5, 7, 500],
      ],
    },
    nap: { cells: row(5, [2, 3, 4, 5], 700), loop: true },
  },
  stand: "stand",
  nap: "nap",
  run: BASE_ACTING.run,
  leap: "leap",
  gestures: {
    click: ["kick", "poke", "paw"],
    pick: ["poke", "paw"],
    field: ["poke", "paw"],
    far: ["paw", "poke"],
    type: ["sit-type"],
    key: ["paw", "sit-type"],
    scroll: ["bow"],
    drag: ["tug"],
    working: ["tug"],
    show: ["paw"],
    read: ["read"],
    complete: ["celebrate"],
    error: ["weep"],
  },
  performances: {
    dribble: ["paw", "bow"],
    shoot: ["leap", "paw"],
    kick: ["kick"],
    dance: ["bow", "tilt", "leap", "beg"],
    run: ["tug"],
    wave: ["wave"],
    cheer: ["celebrate"],
    think: ["ponder"],
    sleep: ["nap"],
  },
  life: {
    between: [
      { act: "ponder", weight: 2 },
      { act: "tilt", weight: 2 },
      { act: "bow", times: [2, 3] },
      { act: "beg" },
    ],
    reading: [{ act: "read" }],
    puzzled: [{ act: "wonder" }],
    waiting: [{ act: "tilt" }, { act: "beg" }],
    greeting: [{ act: "wave", times: [3, 3] }],
    resting: [
      { act: "tilt" },
      { act: "bow", times: [3, 5] },
      { act: "beg" },
      { act: "wave", times: [3, 5] },
    ],
  },
};
