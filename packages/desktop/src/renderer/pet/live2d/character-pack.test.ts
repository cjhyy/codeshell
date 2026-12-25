import { describe, expect, test } from "bun:test";
import {
  companionFeetOffset,
  MIMI_APPEARANCES,
  type MimiCompanionState,
} from "../../../shared/mimi-companion";
import pack from "../../assets/mimi-papillon/performer-pack.json";
import makiPoses from "../../assets/maki/poses.json";
import shiroPoses from "../../assets/shiro/poses.json";
import { GESTURE_KINDS } from "./acting";
import { BASE_ACTING } from "./character-acting";
import { packActs, parseCharacterPack } from "./character-pack";
import {
  parsePoseLibrary,
  poseBehavior,
  poseHitClipPath,
  poseLayout,
  posePick,
  POSE_NAMES,
  type PoseLibrary,
} from "./pose-library";
import { CHARACTER_RENDERERS } from "./MimiCompanionWindow";
import { cellStyle } from "./sprite-act";
import { SPRITE_CHARACTERS, spriteCharacter } from "./sprite-characters";

const bundled = parseCharacterPack(pack);

describe("character pack", () => {
  test("the bundled pack parses and every move becomes an act of its own row", () => {
    const { sheet, acts } = packActs(bundled);
    expect(Object.keys(acts).sort()).toEqual(["kick", "lie-wait", "poke", "sit-type"]);
    expect(acts.kick).toEqual({
      performer: true,
      cells: [0, 1, 2, 3, 4].map((column) => [1, column, 110]),
      contact: 2,
      facing: "right",
    });
    expect(acts["sit-type"]).toMatchObject({ performer: true, loop: true });
    expect(sheet).toMatchObject({ columns: 8, rows: 4, feetY: 203 });
    // Feet at y=186 scaled 1.25 about y=203 land 21.25 cell px high; move them down.
    expect(cellStyle(sheet, acts.kick!.cells[2]!, false).transform).toBe(
      `translateY(${((17 * 1.25) / 208) * 100}%) scale(1.25, 1.25)`,
    );
  });

  test("rejects a pack whose move leaves its atlas", () => {
    const broken = structuredClone(pack) as Record<string, any>;
    broken.moves.kick.frames = 9;
    expect(() => parseCharacterPack(broken)).toThrow();
    expect(() => parseCharacterPack({ ...pack, version: 2 })).toThrow();
  });
});

describe("acting styles", () => {
  const styles = MIMI_APPEARANCES.map(
    (appearance) => [appearance, spriteCharacter(appearance).acting] as const,
  );
  /** Drawings per row of the hatch-pet atlas; the last two rows look around. */
  const drawn = [7, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8];

  test.each(styles)("%s only plays drawings its atlases have", (appearance, style) => {
    const performer = spriteCharacter(appearance).performer;
    for (const [name, act] of Object.entries(style.acts)) {
      expect(act.cells.length, name).toBeGreaterThan(0);
      if (act.performer) expect(performer, name).toBeDefined();
      const sheet = act.performer ? style.performer! : style.base;
      for (const [row, column, ms] of act.cells) {
        expect(row, name).toBeLessThan(sheet.rows);
        expect(column, name).toBeLessThan(act.performer ? sheet.columns : drawn[row]!);
        expect(ms, name).toBeGreaterThanOrEqual(45);
      }
      if (act.contact !== undefined) expect(act.contact, name).toBeLessThan(act.cells.length);
      if (act.ball) expect(style.ball, name).toBeDefined();
    }
    for (const [row, column] of style.look ?? []) expect(column).toBeLessThan(drawn[row]!);
    expect([0, 8]).toContain(style.look?.length ?? 0);
  });

  test.each(styles)("%s has something to do for every kind of work", (_, style) => {
    const named = [
      style.stand,
      style.run.left,
      style.run.right,
      ...(style.leap ? [style.leap] : []),
      ...(style.nap ? [style.nap] : []),
      ...Object.values(style.gestures).flat(),
      ...Object.values(style.life).flatMap((choices) => choices.map(({ act }) => act)),
    ];
    for (const name of named) expect(style.acts[name], name).toBeDefined();
    for (const kind of GESTURE_KINDS) expect(style.gestures[kind]?.length, kind).toBeGreaterThan(0);
  });

  test("iKun varies his clicks and fills the time between them", () => {
    const { acting } = spriteCharacter("ikun-sprite");
    expect(acting.gestures.click!.length).toBeGreaterThanOrEqual(3);
    expect(acting.life.between!.length).toBeGreaterThanOrEqual(4);
    expect(acting.life.resting!.length).toBeGreaterThanOrEqual(4);
    // Out of reach, only something that flies there makes sense.
    for (const name of acting.gestures.far!) expect(acting.acts[name]!.ball).toBeDefined();
    // Nobody lies down in the middle of the work.
    for (const choices of Object.values(acting.life))
      expect(choices.map(({ act }) => act)).not.toContain(acting.nap);
  });

  test("a character without a repertoire plays the standard rows", () => {
    const { acting } = spriteCharacter("shiro-sprite");
    expect(acting).toBe(BASE_ACTING);
    expect(acting.life).toEqual({});
    expect(acting.gestures.click).toEqual(["waving"]);
  });
});

const poseState: MimiCompanionState = {
  enabled: true,
  visible: true,
  size: 200,
  appearance: "shiro-sprite",
  position: { x: 100, y: 100 },
  activity: { id: "a1", action: "idle", phase: "start", startedAt: 0 },
  preview: false,
};
const act = (action: MimiCompanionState["activity"]["action"], extra = {}) => ({
  ...poseState,
  ...extra,
  activity: { ...poseState.activity, action },
});

const library: PoseLibrary = parsePoseLibrary({
  version: 1,
  head: 0.4,
  surfaceScale: 1.5,
  poses: {
    stand: {
      file: "stand.webp",
      width: 200,
      height: 400,
      head: 100,
      anchor: { x: 100, y: 400 },
      facing: "front",
    },
    kick: {
      file: "kick.webp",
      width: 400,
      height: 400,
      head: 100,
      anchor: { x: 100, y: 400 },
      contact: { x: 380, y: 100 },
      facing: "right",
      sfx: "咚!",
    },
    "lie-ledge": {
      file: "lie.webp",
      width: 600,
      height: 200,
      head: 100,
      anchor: { x: 300, y: 190 },
      facing: "right",
    },
  },
});

describe("pose library", () => {
  test("the bundled Shiro library parses and covers every pose", () => {
    const parsed = parsePoseLibrary(shiroPoses);
    expect(Object.keys(parsed.poses).sort()).toEqual([
      "cheer",
      "dash",
      "fail",
      "kick",
      "lie-ledge",
      "look",
      "point",
      "sit-ledge",
      "stand",
      "stomp",
    ]);
  });

  test("every bundled pose has a hit outline that reaches the top of her head", () => {
    for (const raw of [makiPoses, shiroPoses]) {
      const library = parsePoseLibrary(raw);
      for (const [name, pose] of Object.entries(library.poses)) {
        const hit = pose!.hit;
        expect(hit, name).toBeDefined();
        const ys = hit!.filter((_, index) => index % 2 === 1);
        // Images are cropped to the figure: the outline starts on the first row.
        expect(Math.min(...ys), name).toBe(0);
        expect(Math.max(...ys), name).toBe(pose!.height);
      }
      // At the default size most of the head is drawn above the character box,
      // which is why the box alone left her head unclickable.
      const stand = library.poses.stand!;
      const layout = poseLayout(library, stand, poseState, false);
      expect(layout.height + layout.bottom).toBeGreaterThan(poseState.size);
    }
  });

  test("a hit outline becomes a clip-path over the image and must stay inside it", () => {
    const library = parsePoseLibrary(makiPoses);
    const pose = { ...library.poses.stand!, hit: [0, 0, 141, 0, 141, 320, 0, 640] };
    expect(poseHitClipPath(pose)).toBe("polygon(0% 0%, 50% 0%, 50% 50%, 0% 100%)");
    expect(poseHitClipPath({ ...pose, hit: undefined })).toBeUndefined();
    const broken = structuredClone(makiPoses) as Record<string, any>;
    broken.poses.stand.hit = [0, 0, 10, 0, 10, 9999];
    expect(() => parsePoseLibrary(broken)).toThrow();
    broken.poses.stand.hit = [0, 0, 10, 0, 10];
    expect(() => parsePoseLibrary(broken)).toThrow();
  });

  test("rejects unknown poses, anchors outside the image and a missing head", () => {
    const pose = {
      file: "a.webp",
      width: 10,
      height: 10,
      head: 5,
      anchor: { x: 5, y: 10 },
      facing: "front",
    };
    expect(() =>
      parsePoseLibrary({ version: 1, head: 0.3, surfaceScale: 1, poses: { fly: pose } }),
    ).toThrow();
    expect(() =>
      parsePoseLibrary({
        version: 1,
        head: 0.3,
        surfaceScale: 1,
        poses: { stand: { ...pose, anchor: { x: 5, y: 11 } } },
      }),
    ).toThrow();
    expect(() =>
      parsePoseLibrary({
        version: 1,
        head: 0.3,
        surfaceScale: 1,
        poses: { stand: { ...pose, contact: { x: 99, y: 1 } } },
      }),
    ).toThrow();
    expect(() => parsePoseLibrary({ version: 1, surfaceScale: 1, poses: {} })).toThrow();
  });

  test("picks by surface and action, falling back to what the library has", () => {
    expect(posePick(library, { ...poseState, perch: "title-bar" }, false, null)).toBe("lie-ledge");
    // Between two operations of a run she waits on the ledge, ready (or keeps
    // lying when the library has no sitting pose).
    const between = act("click", { perch: "title-bar" });
    expect(posePick(library, between, false, null)).toBe(
      library.poses["sit-ledge"] ? "sit-ledge" : "lie-ledge",
    );
    expect(posePick(library, act("complete", { perch: "title-bar" }), false, null)).toBe(
      "lie-ledge",
    );
    expect(
      posePick(library, act("click", { perch: "on-baseline", element: "button" }), true, null),
    ).toBe("kick");
    // Nothing for a plain click here: the base atlas plays it.
    expect(posePick(library, act("click", { element: "other" }), true, null)).toBeUndefined();
    expect(posePick(library, act("complete"), true, null)).toBe("stand");
    // Moving without a dash pose leaves the moment to the base atlas.
    expect(posePick(library, poseState, false, "left")).toBeUndefined();
  });

  test("Maki points into a field, then sits to type on its rim", () => {
    const maki = spriteCharacter("maki-sprite").poses!.library;
    expect(posePick(maki, act("click", { perch: "on-field", element: "text" }), true, null)).toBe(
      "point",
    );
    // Behind another window there is nothing to point at.
    expect(posePick(maki, act("type"), true, null)).toBe("point");
    expect(posePick(maki, act("type", { work: { visibility: "hidden" } }), true, null)).toBe(
      "sit-ledge",
    );
    expect(posePick(maki, act("type", { perch: "on-field", element: "text" }), true, null)).toBe(
      "sit-ledge",
    );
  });

  test("the anchor sits on the feet line in the middle of the box, head-sized", () => {
    const layout = poseLayout(library, library.poses.stand!, poseState, false);
    const k = (200 * 0.4) / 100;
    expect(layout.width).toBeCloseTo(200 * k);
    expect(layout.left + 100 * k).toBeCloseTo(70);
    expect(layout.bottom).toBeCloseTo(companionFeetOffset(200));
  });

  test("on a control the pose stays larger than the shrunk box", () => {
    const free = poseLayout(library, library.poses.stand!, poseState, false);
    const working = poseLayout(
      library,
      library.poses.stand!,
      { ...poseState, perch: "on-baseline" },
      false,
    );
    expect(working.height / free.height).toBeCloseTo(1.5);
  });

  test("a strike puts the contact pixel on the target, mirrored toward a target on the left", () => {
    const target = { x: 400, y: 160 };
    const right = poseLayout(library, library.poses.kick!, { ...poseState, target }, false, true);
    const k = right.width / 400;
    expect(right.left + 380 * k).toBeCloseTo(target.x - poseState.position.x);
    expect(200 - right.bottom - (400 - 100) * k).toBeCloseTo(target.y - poseState.position.y);
    const left = poseLayout(
      library,
      library.poses.kick!,
      { ...poseState, target: { x: 20, y: 160 } },
      true,
      true,
    );
    expect(left.flip).toBe(true);
    expect(left.left + (400 - 380) * k).toBeCloseTo(20 - poseState.position.x);
    // Not striking: back on the feet line.
    expect(
      poseLayout(library, library.poses.kick!, { ...poseState, target }, false).bottom,
    ).toBeCloseTo(companionFeetOffset(200));
  });

  test("Maki covers every shared moment and only names poses she has", () => {
    const parsed = parsePoseLibrary(makiPoses);
    for (const name of POSE_NAMES) expect(parsed.poses[name]).toBeDefined();
    for (const list of Object.values(parsed.behaviors ?? {}))
      for (const name of list ?? []) expect(parsed.poses[name]).toBeDefined();
  });

  test("nobody only stands there when there is nothing to do", () => {
    for (const raw of [makiPoses, shiroPoses]) {
      const { behaviors, poses } = parsePoseLibrary(raw);
      expect(behaviors?.idle?.length).toBeGreaterThan(1);
      // "Done!" would be a claim, not a pastime.
      const words = (name: string) => poses[name]?.sfx;
      for (const name of behaviors!.idle!) expect(words(name)).not.toBe(words("cheer"));
    }
  });

  test("a character's own poses must be used by a behavior that exists", () => {
    const pose = library.poses.stand!;
    const base = { version: 1, head: 0.3, surfaceScale: 1 };
    expect(
      parsePoseLibrary({
        ...base,
        poses: { stand: pose, piano: pose },
        behaviors: { idle: ["piano"] },
      }).behaviors?.idle,
    ).toEqual(["piano"]);
    // Unused, missing, or under an unknown behavior: a build error.
    expect(() => parsePoseLibrary({ ...base, poses: { stand: pose, piano: pose } })).toThrow();
    expect(() =>
      parsePoseLibrary({ ...base, poses: { stand: pose }, behaviors: { idle: ["piano"] } }),
    ).toThrow();
    expect(() =>
      parsePoseLibrary({
        ...base,
        poses: { stand: pose, piano: pose },
        behaviors: { dance: ["piano"] },
      }),
    ).toThrow();
  });

  test("completion and errors vary per beat but keep the variant they started with", () => {
    const pose = library.poses.stand!;
    const own = parsePoseLibrary({
      version: 1,
      head: 0.3,
      surfaceScale: 1,
      poses: { stand: pose, cheer: pose, wink: pose, fail: pose, pout: pose },
      behaviors: { complete: ["wink"], error: ["pout"] },
    });
    const done = (id: string) =>
      posePick(
        own,
        { ...act("complete"), activity: { ...act("complete").activity, id } },
        true,
        null,
      );
    const seen = new Set(Array.from({ length: 40 }, (_, index) => done(`run-${index}`)));
    expect([...seen].sort()).toEqual(["cheer", "wink"]);
    expect(done("run-7")).toBe(done("run-7"));
    expect(["fail", "pout"]).toContain(posePick(own, act("error"), true, null)!);
    // Without her own variants the shared pose is the only choice.
    expect(posePick(library, act("complete"), true, null)).toBe("stand");
    expect(poseBehavior(own, "complete", 3)).toBe("wink");
    expect(poseBehavior(library, "idle", 3)).toBeUndefined();
  });

  test("every selectable appearance draws its own character", () => {
    for (const appearance of MIMI_APPEARANCES) {
      expect(spriteCharacter(appearance)).toBe(SPRITE_CHARACTERS[appearance]);
      expect(CHARACTER_RENDERERS[appearance]?.id).toBe(appearance);
    }
    expect(spriteCharacter("maki-sprite").name).toBe("Maki");
    expect(spriteCharacter("ikun-sprite").name).toBe("iKun");
  });
});
