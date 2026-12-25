import { describe, expect, test } from "bun:test";
import type { MimiCompanionState } from "../../../shared/mimi-companion";
import { companionActionLabel, companionYields } from "./companion-pose";
import { COMPLETE_CUE_MS, companionCueDuration, ERROR_CUE_MS } from "./sprite-animation";
import { effectAction, SPRITE_EFFECTS, type EffectSet } from "./character-renderer";
import {
  compose,
  PARTICLE_CAP,
  ruleMatches,
  type SegmentContext,
  type SegmentLike,
} from "./companion-composer";
import { CompanionDirector, type DirectorInput } from "./companion-director";
import { evaluatePath, retargetPath, walkFrame, type PathPlan } from "./companion-motion";
import {
  applyComposition,
  composeFrame,
  CompositorLoop,
  pathMotion,
  pruneInstances,
  type AtomInstance,
} from "./companion-compositor";
import {
  DEFAULT_MOTION_PROFILE,
  INTENSITIES,
  mergeProfile,
  MOTION_ACTIONS,
  SEGMENT_KINDS,
  validateProfile,
  type MotionProfile,
} from "./motion-profile";

const state: MimiCompanionState = {
  enabled: true,
  visible: true,
  size: 320,
  appearance: "mimi-sprite",
  position: { x: 100, y: 100 },
  target: { x: 1200, y: -1000 },
  activity: { id: "click-1", action: "click", phase: "start", startedAt: 0 },
  preview: false,
};

describe("companion action presentation", () => {
  test("a cue leaves room for any gesture the character may pick", () => {
    // Mimi reaches a far target with a paw (420 ms) or a poke (480 ms).
    expect(companionCueDuration(state)).toBe(600);
    // A finished run is held long enough to read, within the host's dwell.
    expect(
      companionCueDuration({ ...state, activity: { ...state.activity, action: "complete" } }),
    ).toBe(COMPLETE_CUE_MS);
    expect(
      companionCueDuration({ ...state, activity: { ...state.activity, action: "error" } }),
    ).toBe(ERROR_CUE_MS);
    expect(
      companionCueDuration({ ...state, activity: { ...state.activity, action: "idle" } }),
    ).toBe(0);
  });

  test("an appearance degrades missing actions through its fallbacks, then to idle", () => {
    expect(effectAction(SPRITE_EFFECTS, "complete")).toBe("complete");
    const partial: EffectSet = {
      kind: "sprite",
      supports: new Set(["idle", "observe", "type"]),
      fallback: { key: "type", working: "observe" },
      loop: new Set(["type"]),
    };
    expect(effectAction(partial, "key")).toBe("type");
    expect(effectAction(partial, "working")).toBe("observe");
    expect(effectAction(partial, "complete")).toBe("idle");
    expect(effectAction({ ...partial, fallback: { key: "working", working: "key" } }, "key")).toBe(
      "idle",
    );
  });

  test("a click is named after the control it lands on", () => {
    expect(companionActionLabel({ ...state, element: "text" })).toBe("点进输入框");
    expect(companionActionLabel({ ...state, element: "link" })).toBe("打开链接");
    expect(companionActionLabel({ ...state, element: "other" })).toBe("点击");
    expect(companionActionLabel(state)).toBe("点击");
    expect(
      companionActionLabel({
        ...state,
        element: "slider",
        activity: { ...state.activity, action: "working" },
      }),
    ).toBe("调节滑块");
  });

  test("steps back for the human only while computer use is under way", () => {
    const control = { stopped: false, foregroundHeld: false, userActive: true };
    const at = (action: MimiCompanionState["activity"]["action"]) => ({
      ...state,
      control,
      activity: { ...state.activity, action },
    });
    expect(companionYields(at("click"), false)).toBe(true);
    expect(companionYields(at("type"), false)).toBe(true);
    // Ordinary typing with no run, or a finished run, never fades her.
    expect(companionYields(at("idle"), false)).toBe(false);
    expect(companionYields(at("complete"), false)).toBe(false);
    expect(companionYields(at("error"), false)).toBe(false);
    // The human is on the character itself, or not active at all.
    expect(companionYields(at("click"), true)).toBe(false);
    expect(
      companionYields({ ...at("click"), control: { ...control, userActive: false } }, false),
    ).toBe(false);
  });
});

// ---- Composable animation engine (design §6, §12) ---------------------------

const P = DEFAULT_MOTION_PROFILE;
const seg = (context: Partial<SegmentContext>, durationMs: number | null = 600): SegmentLike => ({
  durationMs,
  beats: [
    { name: "takeoff", atMs: 0 },
    { name: "arrive", atMs: 0 },
    { name: "during", atMs: 0 },
    { name: "contact", atMs: 200 },
    { name: "land", atMs: 600 },
  ],
  context: { segment: "perform", runId: "run-a", step: 1, visibility: "visible", ...context },
});
const names = (c: ReturnType<typeof compose>) => [
  c.pose.name,
  ...c.modifiers.map((a) => a.name),
  ...c.emitters.map((a) => a.name),
  ...c.fx.map((a) => a.name),
  ...c.sfx.map((a) => a.name),
  ...c.overlays.map((a) => a.name),
];

describe("composer: rule order and conditions", () => {
  test("the first matching rule wins; repeated button clicks escalate", () => {
    const button = seg({ action: "click", element: "button", repeat: 1 });
    expect(compose(button, P).ruleId).toBe("click-button");
    const repeated = seg({ action: "click", element: "button", repeat: 3 });
    const c = compose(repeated, P);
    expect(c.ruleId).toBe("click-button-repeat");
    expect(c.pose.name).toBe("stomp");
    expect(c.sfx[0]!.word).toBe("啪!");
    expect(compose(seg({ action: "click", element: "link" }), P).pose.name).toBe("point");
    expect(compose(seg({ action: "click", element: "text" }), P).pose.name).toBe("sit-ledge");
  });

  test("ranges are [min, max): distance 160 is mid, 159 short, 900 long", () => {
    const travel = (distance: number, crossWindow = false) =>
      compose(seg({ segment: "travel", distance, crossWindow }), P).ruleId;
    expect(travel(0)).toBe("travel-short");
    expect(travel(159)).toBe("travel-short");
    expect(travel(160)).toBe("travel-mid");
    expect(travel(160, true)).toBe("travel-cross");
    expect(travel(899)).toBe("travel-mid");
    expect(travel(900)).toBe("travel-long");
    // A missing feature never satisfies a range.
    expect(compose(seg({ segment: "travel" }), P).ruleId).toBe("travel");
    expect(
      ruleMatches(
        { segment: "perform", when: { durationMs: [3000, null] }, use: ["look"] },
        seg({}).context,
      ),
    ).toBe(false);
    expect(compose(seg({ action: "type", durationMs: 3000 }), P).ruleId).toBe("type-long");
    expect(compose(seg({ action: "type", durationMs: 2999 }), P).ruleId).toBe("type");
  });

  test("intensity filters atoms; light keeps only essentials", () => {
    const at = (intensity: (typeof INTENSITIES)[number]) =>
      names(compose(seg({ action: "type", durationMs: 5000 }), P, { intensity }));
    expect(at("light").sort()).toEqual(["focus-glow", "outline", "pill", "sit-ledge"]);
    expect(at("standard")).toContain("keycaps");
    const travel = seg({ segment: "travel", distance: 1000 });
    expect(compose(travel, P, { intensity: "standard" }).emitters.map((e) => e.name)).not.toContain(
      "trail-ghost",
    );
    expect(compose(travel, P, { intensity: "rich" }).emitters.map((e) => e.name)).toContain(
      "trail-ghost",
    );
    expect(compose(travel, P, { intensity: "light" }).path?.name).toBe("dash");
  });

  test("reduced motion keeps only the pose and static overlays", () => {
    const c = compose(seg({ segment: "travel", distance: 400 }), P, { reducedMotion: true });
    expect(c.path).toBeUndefined();
    expect(c.modifiers.length + c.emitters.length + c.fx.length + c.sfx.length).toBe(0);
    expect(c.overlays.every((o) => o.spec.kind === "overlay" && o.spec.static)).toBe(true);
    expect(c.pose.name).toBe("fly");
  });

  test("one pose, overlays of a kind never stack, modifier weight is capped", () => {
    const profile = mergeProfile(P, {
      rules: [
        {
          segment: "rest",
          use: ["kick", "point", "ripple", "ripple@contact", "squash", "bob", "tilt", "shake"],
        },
      ],
    });
    const c = compose(seg({ segment: "rest" }, null), profile);
    expect(c.pose.name).toBe("kick");
    expect(c.overlays.filter((o) => o.name === "ripple")).toHaveLength(1);
    expect(c.modifiers).toHaveLength(4);
    expect(c.modifiers.reduce((s, m) => s + m.weight, 0)).toBeCloseTo(1.5, 5);
  });

  test("without a matching rule a built-in fallback still gives a pose", () => {
    const empty: MotionProfile = { ...P, rules: [] };
    const c = compose(seg({ segment: "rest" }, null), empty);
    expect(c.rule).toBe(-1);
    expect(c.pose.spec.kind === "pose" && c.pose.spec.pose).toBe("stand");
    // A rule whose only pose is filtered still ends with a pose.
    const noPose = mergeProfile(P, { rules: [{ segment: "rest", use: ["sparks"] }] });
    expect(compose(seg({ segment: "rest" }, null), noPose).pose.name).toBe("stand");
  });

  test("element effects live at most the operation plus the tail", () => {
    const c = compose(seg({ action: "click", element: "link" }, 600), P);
    const lock = c.overlays.find((o) => o.name === "lock-on")!;
    expect(lock.durationMs).toBe(600); // follows the operation
    const ripple = c.overlays.find((o) => o.name === "ripple")!;
    expect(ripple.atMs).toBe(200);
    expect(ripple.durationMs).toBeLessThanOrEqual(600 - 200 + 400);
  });
});

describe("composer: seeded variety", () => {
  const button = (runId: string, step = 1) =>
    seg({ action: "click", element: "button", runId, step });

  test("oneOf picks only from its group, with fixed seeds reproducible", () => {
    for (let i = 0; i < 200; i++)
      expect(["kick", "stomp", "point"]).toContain(compose(button(`r${i}`), P).pose.name);
    expect(compose(button("fixed"), P)).toEqual(compose(button("fixed"), P));
    const poses = new Set(
      Array.from({ length: 30 }, (_, i) => compose(button(`run-${i}`), P).pose.name),
    );
    expect(poses.size).toBe(3);
  });

  test("weights shape the distribution", () => {
    let arc = 0;
    const n = 4000;
    for (let i = 0; i < n; i++)
      if (
        compose(seg({ segment: "travel", distance: 400, runId: `w${i}` }), P).path!.name ===
        "arc-fly"
      )
        arc++;
    expect(arc / n).toBeGreaterThan(0.71);
    expect(arc / n).toBeLessThan(0.79);
  });

  test("anti-repeat halves the last pick's weight", () => {
    const group = "kick|stomp|point";
    let kicks = 0;
    const n = 4000;
    for (let i = 0; i < n; i++)
      if (compose(button(`a${i}`), P, { lastPicks: { [group]: "kick" } }).pose.name === "kick")
        kicks++;
    // kick: 0.5 / (0.5 + 1 + 1) = 0.2
    expect(kicks / n).toBeGreaterThan(0.17);
    expect(kicks / n).toBeLessThan(0.23);
    const first = compose(button("x"), P);
    expect(first.picks[group]).toBe(first.pose.name);
  });

  test("every segment × action × element × intensity yields a pose within the particle cap", () => {
    const elements = [
      "text",
      "button",
      "link",
      "menu",
      "list",
      "scroll",
      "other",
      undefined,
    ] as const;
    const stages = [undefined, "early", "long", "enter", "during", "return"];
    const outcomes = [undefined, "complete", "error", "cancelled"] as const;
    let checked = 0;
    for (const segment of SEGMENT_KINDS)
      for (const action of [undefined, ...MOTION_ACTIONS])
        for (const element of elements)
          for (const intensity of INTENSITIES)
            for (const reducedMotion of [false, true])
              for (const [i, stage] of stages.entries()) {
                const c = compose(
                  seg({
                    segment,
                    action,
                    element,
                    stage,
                    outcome: outcomes[i % 4],
                    distance: i * 300,
                    repeat: i,
                    durationMs: i * 1000,
                  }),
                  P,
                  { intensity, reducedMotion },
                );
                expect(c.pose.spec.kind).toBe("pose");
                expect(c.emitters.reduce((s, e) => s + e.count!, 0)).toBeLessThanOrEqual(
                  PARTICLE_CAP,
                );
                checked++;
              }
    expect(checked).toBeGreaterThan(5000);
  });
});

describe("motion profile validation", () => {
  test("the default profile validates cleanly and covers every segment", () => {
    const { problems, profile } = validateProfile(P);
    expect(problems).toEqual([]);
    expect(profile.rules).toHaveLength(P.rules.length);
    for (const segment of SEGMENT_KINDS)
      expect(P.rules.some((r) => r.segment === segment)).toBe(true);
  });

  test("bad rules, unknown atoms and out-of-range values are skipped or clamped, not thrown", () => {
    const { profile, problems } = validateProfile({
      personality: { exaggeration: 5 },
      timing: { tailMs: 2000, readyTimeoutMs: "soon" },
      atoms: {
        ...P.atoms,
        burst: {
          kind: "emitter",
          shape: "dot",
          count: 500,
          speed: 1,
          lifeMs: 100,
          anchor: "body",
          duration: { mode: "fixed", ms: 99999 },
        },
        weird: { kind: "laser" },
      },
      rules: [
        { segment: "dance", use: ["stand"] },
        { segment: "rest", when: { mood: "happy" }, use: ["stand"] },
        { segment: "rest", when: { distance: "far" }, use: ["stand"] },
        { segment: "rest", use: ["ghost-atom"] },
        {
          segment: "rest",
          use: ["ghost-atom", "lie", { oneOf: ["nope", "cheer"] }, { maybe: ["nada", 0.5] }],
        },
      ],
    });
    expect(profile.personality.exaggeration).toBe(1);
    expect(profile.timing.tailMs).toBe(400);
    expect(profile.timing.readyTimeoutMs).toBe(P.timing.readyTimeoutMs);
    const burst = profile.atoms.burst!;
    expect(burst.kind === "emitter" && burst.count).toBe(24);
    expect(burst.duration).toEqual({ mode: "fixed", ms: 10_000 });
    expect(profile.atoms.weird).toBeUndefined();
    expect(profile.rules).toEqual([{ segment: "rest", use: ["lie", { oneOf: ["cheer"] }] }]);
    expect(problems.length).toBeGreaterThanOrEqual(9);
  });

  test("a pack writes only differences; its rules go first", () => {
    const maki = mergeProfile(P, {
      timing: { finaleMs: { complete: 2000 } },
      rules: [{ segment: "perform", action: "click", when: { element: "button" }, use: ["kick"] }],
    });
    expect(maki.timing.finaleMs).toEqual({ ...P.timing.finaleMs, complete: 2000 });
    expect(maki.rules).toHaveLength(P.rules.length + 1);
    for (let i = 0; i < 20; i++)
      expect(
        compose(seg({ action: "click", element: "button", runId: `m${i}` }), maki).pose.name,
      ).toBe("kick");
  });
});

describe("director timeline", () => {
  const setup = () => {
    let now = 1_000;
    const director = new CompanionDirector(P, {
      now: () => now,
      position: { x: 0, y: 0 },
    });
    return {
      director,
      at: (t: number) => ((now = t), director.tick()),
      send: (input: DirectorInput) => director.send(input),
    };
  };
  const click = (id: string, x: number): DirectorInput => ({
    type: "op-start",
    id,
    action: "click",
    target: { x, y: 0 },
    element: "button",
    runId: "r",
  });

  test("a dispatched drag traverses the drop path over the requested duration", () => {
    const { send, at, director } = setup();
    send({ type: "op-start", id: "drag", action: "drag", target: { x: 0, y: 0 }, runId: "r" });
    send({ type: "op-move", id: "drag", target: { x: 120, y: 0 }, durationMs: 850 });
    expect(at(1_425).kind).toBe("travel");
    expect(director.positionAt().x).toBeCloseTo(60);
    expect(at(1_850).kind).toBe("perform");
    expect(director.positionAt().x).toBe(120);
  });

  test("a one-shot travels first and performs on arrival", () => {
    const { send, at } = setup();
    const travel = send(click("a", 400));
    expect(travel.kind).toBe("travel");
    expect(travel.durationMs).toBe(240); // 400 × 0.75 ms/point, and in a hurry
    expect(travel.beats.find((b) => b.name === "land")!.atMs).toBe(240);
    expect(at(1_239).kind).toBe("travel");
    const perform = at(1_240);
    expect(perform.kind).toBe("perform");
    expect(perform.startedAt).toBe(1_240);
    expect(perform.durationMs).toBe(P.timing.performMs);
  });

  test("she hurries where an input waits for her, and takes her time otherwise", () => {
    const trip = (action: "click" | "type" | "key" | "drag" | "scroll", x: number) =>
      setup().send({ type: "op-start", id: "a", action, target: { x, y: 0 } }).durationMs;
    for (const action of ["click", "type", "key", "drag"] as const)
      expect([trip(action, 400), trip(action, 3_000)]).toEqual([240, 480]);
    // A scroll begins while she is under way.
    expect([trip("scroll", 400), trip("scroll", 3_000)]).toEqual([300, 800]);
  });

  describe("a batch step", () => {
    const step = (
      id: string,
      x: number,
      tempo: { arriveMs?: number; contactMs: number; performMs?: number },
    ) => ({ ...click(id, x), tempo }) as DirectorInput;
    const contact = (segment: { beats: Array<{ name: string; atMs: number }> }) =>
      segment.beats.find(({ name }) => name === "contact")!.atMs;

    test("arrives and touches its control on the batch's pace", () => {
      const { send, at, director } = setup();
      const pace = { arriveMs: 260, contactMs: 200, performMs: 330 };
      expect(send(step("a", 400, pace)).durationMs).toBe(260);
      at(1_160);
      expect(director.gestureTempo(1_160)).toEqual({ contactMs: 300, performMs: 430 });
      const perform = at(1_260);
      expect([contact(perform), perform.durationMs]).toEqual([200, 330]);
      expect(director.gestureTempo(1_300)).toEqual({ contactMs: 160, performMs: 290 });
    });

    test("too little time for the way is still a trip, and the contact catches up", () => {
      const { send, at } = setup();
      // 600 points in 100 ms would be a jump; half the usual time is a sprint.
      expect(
        send(step("a", 600, { arriveMs: 100, contactMs: 200, performMs: 400 })).durationMs,
      ).toBe(225);
      const perform = at(1_225);
      expect([contact(perform), perform.durationMs]).toEqual([75, 275]);
      const { send: again, at: later } = setup();
      again(step("a", 800, { arriveMs: 0, contactMs: 60, performMs: 90 }));
      expect(contact(later(1_300))).toBe(40);
    });

    test("more time than the way needs is spent there, not in slow motion", () => {
      const { send, at } = setup();
      expect(
        send(step("a", 100, { arriveMs: 400, contactMs: 200, performMs: 330 })).durationMs,
      ).toBe(256);
      expect(contact(at(1_256))).toBe(344);
    });

    test("at the same control she acts right away, and touches it when the input does", () => {
      const { send, at } = setup();
      const perform = send(step("a", 0, { arriveMs: 150, contactMs: 120, performMs: 260 }));
      expect(perform.kind).toBe("perform");
      expect([contact(perform), perform.durationMs]).toEqual([270, 410]);
      expect(at(1_410).kind).toBe("ready");
    });

    test("the first one hurries there, for the whole batch waits for it", () => {
      const { send, at, director } = setup();
      expect(send(step("a", 400, { contactMs: 95, performMs: 225 })).durationMs).toBe(240);
      expect(contact(at(1_240))).toBe(95);
      expect(director.gestureTempo(1_240)).toEqual({ contactMs: 95, performMs: 225 });
      const { send: far } = setup();
      expect(far(step("a", 3_000, { contactMs: 95 })).durationMs).toBe(480);
    });

    test("a single operation keeps its usual beat", () => {
      const { send, at, director } = setup();
      send(click("a", 400));
      at(1_240);
      expect(director.gestureTempo(1_240)).toEqual({ contactMs: 210 });
      send({ type: "op-start", id: "t", action: "type", runId: "r" });
      expect(director.gestureTempo(1_400)).toBeUndefined();
    });
  });

  test("steps of a run are joined by ready, never rest, until readyTimeoutMs", () => {
    const { send, at } = setup();
    send(click("a", 400));
    send({ type: "op-end", id: "a" });
    expect(at(1_240 + 600).kind).toBe("ready");
    expect(at(1_240 + 600 + 2_999).kind).toBe("ready");
    const next = send(click("b", 800));
    expect(next.kind).toBe("travel");
    expect(next.context.step).toBe(2);
    expect(next.from).toEqual({ x: 400, y: 0 });
    expect(at(1_000_000).kind).toBe("rest");
  });

  test("a sustained operation performs until it ends, then ready", () => {
    const { send, at } = setup();
    send({ type: "op-start", id: "t", action: "type", element: "text", estimatedMs: 4000 });
    const perform = at(1_000);
    expect(perform.kind).toBe("perform");
    expect(perform.durationMs).toBeNull();
    expect(perform.context.durationMs).toBe(4000);
    expect(at(60_000).kind).toBe("perform");
    at(60_100);
    expect(send({ type: "op-end", id: "t" }).kind).toBe("ready");
  });

  test("a field write that finishes in transit does not start typing on arrival", () => {
    const { send, at } = setup();
    send({ type: "op-start", id: "t", action: "type", target: { x: 600, y: 0 } });
    at(1_020);
    send({ type: "op-end", id: "t" });
    expect(at(1_359).kind).toBe("travel");
    const arrival = at(1_360);
    expect(arrival.kind).toBe("ready");
    expect(arrival.to).toEqual({ x: 600, y: 0 });
    expect(at(1_700).kind).toBe("ready");
  });

  test("a rejected key ends at the live position and leaves the run ready", () => {
    const { send, at } = setup();
    send({ type: "op-start", id: "key", action: "key", target: { x: 400, y: 0 } });
    expect(at(1_200).kind).toBe("travel");
    const where = { x: 250, y: 16 };
    const ready = send({ type: "op-end", id: "key", failed: true, from: where });
    expect(ready).toMatchObject({ kind: "ready", from: where, to: where });
    expect(at(1_500).kind).toBe("ready");
    const next = send(click("next", 500));
    expect(next.from).toEqual(where);
    expect(next.context.step).toBe(2);
  });

  test("a new intent mid-trip starts from the current position and is marked for retarget", () => {
    const { send, at } = setup();
    expect(send(click("a", 800)).opId).toBe("a"); // 480 ms trip
    at(1_240);
    const again = send(click("b", 0));
    expect(again.interrupted).toBe(true);
    expect(again.opId).toBe("b");
    expect(again.from.x).toBeCloseTo(400, 0);
  });

  test("hold freezes the segment and resumes from the freeze point", () => {
    const { send, at } = setup();
    send(click("a", 800));
    at(1_200);
    const hold = send({ type: "hold", held: true });
    expect(hold.kind).toBe("hold");
    expect(hold.context.stage).toBe("early");
    expect(at(1_200 + P.timing.holdLongMs).context.stage).toBe("long");
    expect(at(20_000).kind).toBe("hold");
    const resumed = send({ type: "hold", held: false });
    expect(resumed.kind).toBe("travel");
    expect(resumed.context.resumedFromHold).toBe(true);
    expect(20_000 - resumed.startedAt).toBe(200);
    expect(at(20_000 + 279).kind).toBe("travel");
    expect(at(20_000 + 280).kind).toBe("perform");
  });

  test("cancelling a click leaves it finished after releasing the stopped hold", () => {
    const { send, at } = setup();
    send(click("a", 400));
    expect(at(1_300).kind).toBe("perform");
    send({ type: "op-end", id: "a" });
    const position = { x: 398, y: 0 };
    send({ type: "cancel", from: position });
    expect(send({ type: "hold", held: true }).kind).toBe("hold");
    at(1_400);
    send({ type: "op-end", id: "a" });
    expect(send({ type: "hold", held: false })).toMatchObject({
      kind: "rest",
      to: position,
      context: { runId: "idle", step: 0 },
    });
    const next = send(click("b", 800));
    expect(next.opId).toBe("b");
    expect(next.from).toEqual(position);
    expect(next.context.step).toBe(1);
  });

  test("hidden she works on where she is, and goes to the work once it is back", () => {
    const { send, at } = setup();
    send(click("a", 400));
    at(2_000);
    const enter = send({ type: "visibility", visible: false });
    expect([enter.kind, enter.context.stage, enter.context.visibility]).toEqual([
      "background",
      "enter",
      "background",
    ]);
    expect([enter.to.x, enter.interrupted]).toEqual([400, undefined]);
    expect(at(10_000).context.stage).toBe("during");
    expect(send(click("b", 600)).kind).toBe("background");
    const back = send({ type: "visibility", visible: true });
    expect([back.kind, back.opId, back.from.x, back.to.x]).toEqual(["travel", "b", 400, 600]);
    expect(at(back.startedAt + back.durationMs!).kind).toBe("perform");
    // With nothing left to do there she just stays.
    send({ type: "visibility", visible: false });
    send({ type: "op-end", id: "b" });
    const idle = send({ type: "visibility", visible: true });
    expect([idle.kind, idle.context.stage, idle.to.x]).toEqual(["background", "return", 600]);
    expect(at(idle.startedAt + idle.durationMs!).kind).toBe("ready");
  });

  test("covered on her way, she finishes the trip instead of stopping in mid-air", () => {
    const { send, at, director } = setup();
    send(click("a", 400));
    at(1_120);
    const { x } = director.positionAt();
    const enter = send({ type: "visibility", visible: false });
    expect([enter.kind, enter.from.x, enter.to.x, enter.interrupted]).toEqual([
      "background",
      x,
      400,
      true,
    ]);
    expect(at(enter.startedAt + enter.durationMs!).to.x).toBe(400);
  });

  test("the finale lasts finaleMs", () => {
    const { send, at, director } = setup();
    send(click("a", 400));
    at(20_000);
    const finale = send({ type: "outcome", outcome: "error" });
    expect([finale.kind, finale.durationMs]).toEqual(["finale", P.timing.finaleMs.error]);
    expect(at(20_000 + P.timing.finaleMs.error - 1).kind).toBe("finale");
    expect(at(20_000 + P.timing.finaleMs.error).kind).toBe("rest");
    expect(director.segment.context.runId).toBe("idle");
  });

  test("capture is a bypass that leaves the timeline where it was", () => {
    const { send, at } = setup();
    send(click("a", 400));
    expect(send({ type: "capture", on: true }).kind).toBe("capture");
    at(5_000);
    const back = send({ type: "capture", on: false });
    expect(back.kind).toBe("travel");
    expect(back.context.resumedFromHold).toBeUndefined();
  });
});

describe("motion engine", () => {
  test("every curve starts at from and ends at to", () => {
    for (const curve of ["line", "ease", "arc", "hop", "dash", "float", "sneak"] as const) {
      const plan: PathPlan = {
        curve,
        from: { x: 0, y: 0 },
        to: { x: 300, y: 100 },
        durationMs: 500,
      };
      expect(evaluatePath(plan, 0).position.x).toBeCloseTo(0, 5);
      expect(evaluatePath(plan, 500).position).toEqual({ x: 300, y: 100 });
    }
    // Smooth to the eye: a soft start, and no rush in the middle of the way.
    for (const curve of ["ease", "arc", "dash", "float", "sneak"] as const) {
      const plan: PathPlan = {
        curve,
        from: { x: 0, y: 0 },
        to: { x: 600, y: 0 },
        durationMs: 300,
      };
      const frames = Array.from({ length: 19 }, (_, i) => evaluatePath(plan, (i * 300) / 18));
      const steps = frames
        .slice(1)
        .map(({ position }, i) =>
          Math.hypot(position.x - frames[i]!.position.x, position.y - frames[i]!.position.y),
        );
      const mean = steps.reduce((sum, value) => sum + value, 0) / steps.length;
      expect(Math.max(...steps) / mean).toBeLessThan(1.7);
      expect(steps[0]! / mean).toBeLessThan(0.7);
      expect(steps.at(-1)! / mean).toBeLessThan(0.7);
    }
    const hop = evaluatePath(
      { curve: "hop", from: { x: 0, y: 0 }, to: { x: 200, y: 0 }, durationMs: 400 },
      200,
    );
    expect(hop.position.y).toBeLessThan(-29);
  });

  test("retargeting keeps the velocity continuous", () => {
    const plan: PathPlan = {
      curve: "arc",
      from: { x: 0, y: 0 },
      to: { x: 600, y: 0 },
      durationMs: 600,
    };
    const live = evaluatePath(plan, 250);
    const next = retargetPath(live, { x: 100, y: 300 }, 500);
    const start = evaluatePath(next, 0);
    expect(start.position.x).toBeCloseTo(live.position.x, 6);
    expect(start.velocity.x).toBeCloseTo(live.velocity.x, 6);
    expect(start.velocity.y).toBeCloseTo(live.velocity.y, 6);
    const soon = evaluatePath(next, 1);
    expect(Math.abs(soon.velocity.x - live.velocity.x)).toBeLessThan(0.05);
    expect(evaluatePath(next, 500).position).toEqual({ x: 100, y: 300 });
  });

  test("walk frames follow progress, not time", () => {
    expect(walkFrame(0, 280, 8)).toBe(0);
    expect(walkFrame(0.5, 280, 8)).toBe(5);
    expect(walkFrame(1, 280, 8)).toBe(2);
  });
});

describe("compositor", () => {
  const composition = (context: Partial<SegmentContext>, durationMs: number | null = 600) =>
    compose(seg(context, durationMs), P, { intensity: "rich" });

  test("modifiers add translations and rotations and multiply scales, weighted", () => {
    const mk = (name: string, keys: object[], weight = 1): AtomInstance => ({
      key: name,
      startAt: 0,
      atom: {
        name,
        beat: "enter",
        atMs: 0,
        durationMs: 1000,
        weight,
        spec: {
          kind: "modifier",
          track: "modifier",
          keys: keys as never,
          strength: 1,
          duration: { mode: "fixed", ms: 1000 },
          interrupt: "fade",
          intensity: "standard",
        },
      },
    });
    const frame = composeFrame(
      [
        mk("a", [
          { at: 0, dx: 10, sx: 2, rotate: 10 },
          { at: 1, dx: 10, sx: 2, rotate: 10 },
        ]),
        mk(
          "b",
          [
            { at: 0, dx: 4, sx: 1.5, rotate: -4 },
            { at: 1, dx: 4, sx: 1.5, rotate: -4 },
          ],
          0.5,
        ),
      ],
      500,
      { rest: { x: 1, y: 2 } },
    );
    expect(frame.root).toEqual({ x: 1, y: 2 });
    expect(frame.poseTransform.dx).toBeCloseTo(12, 6);
    expect(frame.poseTransform.rotate).toBeCloseTo(8, 6);
    expect(frame.poseTransform.sx).toBeCloseTo(2 * 1.25, 6);
    expect(frame.poseTransform.sy).toBe(1);
  });

  test("interruption follows each atom's policy and open-ended atoms carry over", () => {
    const first = composition({ action: "type", durationMs: 5000 }, null);
    let live = applyComposition([], first, { id: 1, startedAt: 0 }, 0);
    const outline = live.find((i) => i.atom.name === "outline")!;
    expect(composeFrame(live, 1_000, { rest: { x: 0, y: 0 } }).particles.length).toBeGreaterThan(0);
    const next = composition({ segment: "ready" }, 3000);
    live = applyComposition(live, next, { id: 2, startedAt: 1_000 }, 1_000);
    // The window outline keeps going: same instance, same start.
    expect(live.find((i) => i.atom.name === "outline")).toMatchObject({
      key: outline.key,
      startAt: 0,
    });
    const old = (name: string) => live.find((i) => i.atom.name === name && i.key.startsWith("1:"))!;
    expect(old("sit-ledge").endAt).toBe(1_000); // cut
    expect(old("type-nod").fadeFrom).toBe(1_000); // fade
    expect(old("type-nod").endAt).toBe(1_120);
    expect(old("keycaps").stopEmitAt).toBe(1_000); // finish: particles live out
    const frame = composeFrame(live, 1_060, { rest: { x: 0, y: 0 } });
    expect(frame.pose?.atom).toBe("stand");
    expect(frame.particles.length).toBeGreaterThan(0);
    expect(composeFrame(live, 1_060, { rest: { x: 0, y: 0 } }).poseTransform).toBeDefined();
    const later = pruneInstances(live, 1_800);
    expect(
      later
        .filter((i) => i.key.startsWith("1:"))
        .map((i) => i.atom.name)
        .sort(),
    ).toEqual(["outline", "pill"]);
  });

  test("contact effects finish at their own click while the next click begins", () => {
    const click = composition({ action: "click", element: "button", repeat: 3 });
    const first = { x: 100, y: 120 };
    const second = { x: 224, y: 120 };
    const old = applyComposition([], click, { id: 1, startedAt: 0 }, 0, first);
    const live = applyComposition(old, click, { id: 2, startedAt: 250 }, 250, second);
    const frame = composeFrame(live, 470, { rest: second });
    expect(
      frame.fx.filter(({ atom }) => atom.name === "impact-star").map(({ origin }) => origin),
    ).toEqual([second, first]);
    expect(frame.sfx.map(({ origin }) => origin)).toEqual([second, first]);
    expect(frame.particles.filter(({ shape }) => shape === "spark")).toContainEqual(
      expect.objectContaining({ origin: first }),
    );
    expect(frame.particles.filter(({ shape }) => shape === "spark")).toContainEqual(
      expect.objectContaining({ origin: second }),
    );
  });

  test("particles stay within the global cap, newest kept", () => {
    const c = composition({ segment: "finale", outcome: "complete" }, 1600);
    const instances = [0, 1, 2].flatMap((n) =>
      applyComposition([], c, { id: n + 10, startedAt: n * 10 }, n * 10),
    );
    const frame = composeFrame(instances, 700, { rest: { x: 0, y: 0 } });
    expect(frame.particles.length).toBe(PARTICLE_CAP);
    expect(Math.min(...frame.particles.map((p) => p.bornAt))).toBeGreaterThan(0);
  });

  test("the path drives the root; an interrupted trip retargets", () => {
    const c = composition({ segment: "travel", distance: 1000 });
    const segment = {
      startedAt: 100,
      durationMs: 800,
      from: { x: 0, y: 0 },
      to: { x: 1000, y: 0 },
    };
    const motion = pathMotion(segment, c)!;
    expect(motion.plan.curve).toBe("dash");
    const frame = composeFrame([], 500, { motion, rest: { x: 0, y: 0 } });
    expect(frame.root.x).toBeGreaterThan(500);
    const retarget = pathMotion({ ...segment, interrupted: true }, c, {
      position: frame.root,
      velocity: frame.velocity,
    })!;
    expect(retarget.plan.curve).toBe("hermite");
  });

  test("the loop renders each frame until stopped", () => {
    const queue: Array<(t: number) => void> = [];
    const times: number[] = [];
    const loop = new CompositorLoop(
      (t) => {
        times.push(t);
        if (t >= 3) loop.stop();
      },
      { request: (cb) => queue.push(cb), cancel: () => {} },
    );
    loop.start();
    for (let t = 1; queue.length && t < 10; t++) queue.shift()!(t);
    expect(times).toEqual([1, 2, 3]);
    expect(loop.running).toBe(false);
  });
});

describe("edited motion rules", () => {
  test("an edit goes in front of the defaults; a broken edit falls back to them", async () => {
    const { editedProfile } = await import("./useCompanionMotion");
    const { DEFAULT_MOTION_PROFILE } = await import("./motion-profile");
    expect(editedProfile(undefined)).toBe(DEFAULT_MOTION_PROFILE);
    expect(editedProfile("{not json")).toBe(DEFAULT_MOTION_PROFILE);
    const edited = editedProfile(
      JSON.stringify({ rules: [{ segment: "perform", action: "click", use: ["stomp"] }] }),
    );
    expect(edited.rules.length).toBe(DEFAULT_MOTION_PROFILE.rules.length + 1);
    expect(edited.rules[0]).toMatchObject({
      segment: "perform",
      action: ["click"],
      use: ["stomp"],
    });
    // An unknown atom is skipped, never fatal.
    const skipped = editedProfile(
      JSON.stringify({ rules: [{ segment: "perform", use: ["no-such-atom"] }] }),
    );
    expect(skipped.rules.length).toBeGreaterThanOrEqual(DEFAULT_MOTION_PROFILE.rules.length);
  });
});
