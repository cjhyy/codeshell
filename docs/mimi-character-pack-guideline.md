# Mimi character pack guideline

How Mimi's computer-use performance is drawn, and how to change or replace the character without touching execution, the stage model or the choreographer. Reference effect: the anime-mascot computer-use clip from 2026-10-26 (see the design doc §11). Window and control edges are floors, and each action is a physical move.

## 1. Layers and what a pack owns

```
CUA execution ─▶ activity events ─▶ choreographer ─▶ stage model ─▶ renderer (character pack)
                 (content-free)      (gesture state)   (where, perch,   (which frames, how big,
                                                        working size)    which way, contact)
```

- The **stage model** (`src/main/computer-use/stage-model.ts`) decides where the character stands and on what. It outputs `position`, `perch` and `size`. The perch is one of `on-field`, `on-baseline`, `title-bar`, `beside-target` or `screen-corner`. A character change never edits it.
- The **character pack** decides how that stance is drawn: which move, which frames, how big relative to the base art, which way it faces, and on which frame it makes contact. It is pure data plus one atlas.
- The **renderer** (`src/renderer/pet/live2d/SpriteActor.tsx`) plays acts. `character-acting.ts` lists a character's acts, taken from the base atlas and, through `packActs`, from the pack. It also says which acts suit which operation, and which ones fill the time in between. An act may come from either atlas, so a partial pack is always valid.

## 2. Geometry contract

All art uses 192×208 cells. These numbers are shared through `COMPANION_CELL` in `src/shared/mimi-companion.ts`:

| Constant                  | Value                                            | Meaning                                                       |
| ------------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| Cell                      | 192×208                                          | Every atlas, base or pack                                     |
| Base feet line            | y = 203                                          | Where the base atlas's feet rest; packs are aligned to it     |
| Sprite box                | 70% of the character height wide, aspect 192/208 | Set by CSS                                                    |
| `COMPANION_SPRITE_BOTTOM` | 25 px                                            | Room under the sprite for the action label                    |
| `companionFeetOffset(h)`  | 25 + margin under feet                           | The stage model grounds on this; keep it in sync with the CSS |
| `WORK_SCALE`              | 0.55                                             | Size while standing on a control                              |

A pack move whose feet sit elsewhere declares `feetY`. The renderer shifts and scales the frame about the base feet line, so the art never needs re-registering.

## 3. Moves

| Move       | Suits                                         | Frames | Kind     | Contact | Facing | Art direction                                                                                                          |
| ---------- | --------------------------------------------- | ------ | -------- | ------- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| `sit-type` | Text entry, a key                             | 6      | loop     | —       | front  | Seated on a ledge (the cell's bottom edge is the field's top edge), hind paws dangling, front paws tapping alternately |
| `kick`     | A click on a button                           | 5      | one-shot | 2       | right  | Crouch, wind-up, leg fully extended right on contact, follow-through, settle                                           |
| `poke`     | A click on a button, a link or a field        | 4      | one-shot | 2       | right  | Lean, raise paw, paw straight out right on contact, return                                                             |
| `lie-wait` | Waiting on a title bar; not in use at present | 6      | loop     | —       | front  | Belly on the ledge, chin on paws, slow tail wag and blink                                                              |

Rules for any new move:

- Add it to `gestures` (what it suits) or `life` (between operations) in `character-acting.ts`. `character-pack.test.ts` checks the lists of every bundled character. Give a common operation at least two acts, or the same one plays every time.
- One-shot moves should declare a `contact` frame. The renderer fires the impact burst on it and stretches or shortens the frames before it, so that the contact falls on the driver's input. An operation takes one act for its whole duration.
- The first frame should follow from standing and the last one should lead back to it. The act may be cut short when the next step of a batch begins.
- Draw `right`-facing art when the move has a direction; the renderer mirrors it toward a target on the left. Only mirror art whose identity survives a flip. Mimi's red cheek patch switches cheeks, which is accepted for her. A character with asymmetric text or a logo needs a separate left row.
- Keep effects out of the art: no speed lines, dust or shadows. Effects are CSS (`.mimi-impact`, `.mimi-companion--dash-*`) so every character gets them.

## 4. Manifest (`performer-pack.json`)

```json
{
  "version": 1,
  "atlas": "performer-v1.webp",
  "columns": 8,
  "rows": 4,
  "cell": { "width": 192, "height": 208 },
  "moves": {
    "kick": {
      "row": 1,
      "frames": 5,
      "frameMs": 110,
      "loop": false,
      "contact": 2,
      "feetY": 186,
      "scale": 1.25,
      "facing": "right"
    }
  }
}
```

`parseCharacterPack` validates it strictly. It enforces cells of exactly 192×208, rows and frames within the atlas, `contact` before the last frame, `frameMs` 40–1000, `scale` 0.5–2, and a `facing` of `front` or `right`. A pack that fails is a build error, never a silent fallback.

Measure `scale` so that heads stay the same size as in the base idle frame. Compare a front-facing frame's ear span against the base idle frame (133 px for Mimi), or eyeball it with `assemble.py check`. Measure `feetY` as the lowest opaque row of a planted frame; `assemble.py atlas` prints it.

## 5. Regenerating or extending Mimi

Requires a signed-in `codex` CLI with the `hatch-pet` and `imagegen` skills; the base atlas came from the same pipeline.

```sh
cd packages/desktop
RUN=/tmp/mimi-pack-run
scripts/mimi-pack/generate.sh "$RUN"             # or name moves: generate.sh "$RUN" kick
# review $RUN/decoded/*.png: frame count, identity, flat green background
python3 scripts/mimi-pack/assemble.py atlas --run "$RUN"   # writes the atlas, prints feetY
python3 scripts/mimi-pack/assemble.py check --run "$RUN"   # scale-check.png on one floor
```

- `prompts/<move>.txt` holds the art direction for each move. To add a move, add its prompt, a manifest entry and its place in `character-acting.ts`.
- Every strip is grounded on `refs/base.png` (base idle cell) and `refs/style-sheet.png` (six base cells). Never generate a strip from text alone.
- Regenerate a whole row, never single cells, so a row stays one generation.

## 6. Adding or replacing a character

Characters are selectable: Settings → Mimi → 移动角色 sets `appearance` on the presence owner, which persists it and forwards it to the moving surface. Mimi (`mimi-sprite`), Shiro (`shiro-sprite`, a chibi anime girl) and Maki (`maki-sprite`, a chibi derivative of a copyrighted anime character; shipping it in a release needs separate sign-off) ship today.

**Another sprite character.**

1. Create its base 8×11 atlas with `hatch-pet` (rows idle … review plus 16 look directions) and save it as `src/renderer/assets/<name>/spritesheet-v2.webp`.
2. Copy a `performer-pack.json` into the same folder and write `scripts/mimi-pack/prompts/<name>/<move>.txt` for each move. Describe the character's own body: paws for Mimi, hands and sneakers for Shiro.
3. Run section 5 with `PACK_CHARACTER=<name>` on both `generate.sh` and `assemble.py`, then update `feetY` and `scale`. Edit `STYLE_CELLS` in `assemble.py` if the best reference cells differ.
4. Register it: add the id to `MIMI_APPEARANCES` (`src/shared/mimi-companion.ts`), an entry to `SPRITE_CHARACTERS` (`sprite-characters.ts`) and `CHARACTER_RENDERERS`, and an option on the settings page.
5. Write its acts in `character-acting.ts`, starting from `MIMI_ACTING`. Look at the actual drawings before choosing cells, and measure `drawn.scale` on the face so that she keeps her size from one act to the next. The stage model and choreographer do not change. A character without its own list uses `BASE_ACTING`, which only needs the base atlas.

**A different renderer (3D, video).** Implement a `CharacterRenderer` (`character-renderer.ts`) with its own `Actor` and `EffectSet`. The Live2D prototype was removed on 2026-11-02: its sample model had no typing or contact motions, and it needed a separately licensed runtime.

- The Actor receives the same `CharacterActorProps`. That includes `state.perch` for the surface and `state.size` for the working size, already scaled. It also receives `onContact` to fire the impact burst.
- It receives `trip` (how far and how long she travels) and `tempo` (when to touch the control, and how long the act may take). A batch only looks fluid when both are followed.
- Map the operations to authored motions. Unsupported actions degrade through `EffectSet.fallback`.
- Keep the feet line contract: the renderer must put the feet `companionFeetOffset(size)` above the box bottom, or the stage model's grounding breaks.

## 6a. Key poses (Shiro)

Shiro does not loop small cells. Like the reference clip, she holds one large illustration per moment and swaps it every few hundred milliseconds (`PoseActor`, `pose-library.ts`, `assets/shiro/poses.json`).

| Pose             | When                                        | Pinned on                                         |
| ---------------- | ------------------------------------------- | ------------------------------------------------- |
| `lie-ledge`      | `title-bar`, waiting or observing           | belly line on the window's top edge               |
| `sit-ledge`      | `on-field`, typing or clicking into a field | seat on the field's top edge, legs over the field |
| `kick`           | click on a button                           | the sole on the target while it lands             |
| `stomp`          | other clicks                                | the sole on the target while it lands             |
| `point`          | click on a link; typing away from a field   | feet                                              |
| `look`           | observe, scroll, working                    | feet                                              |
| `dash`           | travel or a human drag                      | body line                                         |
| `stand`          | idle elsewhere                              | feet                                              |
| `cheer` / `fail` | run complete / error                        | feet / seat                                       |

- Each pose declares `anchor` (the pixel on the feet line), `head` (head height in pixels; every pose is drawn at `head × box height`), `facing`, and optionally `contact` and `sfx`. A pose with `contact` is drawn with that pixel on the target while a click lands; `sfx` is the word shown on contact.
- On a control the stage model shrinks the box; poses are drawn `surfaceScale` larger so a kick reaches the control.
- `behaviors` (optional) lists a character's own poses for `idle`, `hover`, `complete` and `error`; every pose that is not a shared moment must be named by a behavior. At rest `PoseActor` plays an `idle` pose every 5–12 s (more or less often with the animation intensity) and a `hover` pose after the pointer rests on her for 450 ms; `complete`/`error` poses are picked alongside `cheer`/`fail` as variants; the docked widget plays `idle` instead of some trots. Shiro spends her rest in `look`, `lie-ledge` and `sit-ledge`. Maki has poses of her own (`twirl`, `piano`, `tomato`, `shy`, `wink`, `pout`; prompts in `prompts/maki-poses/`).
- Generate with `scripts/mimi-pack/generate-poses.sh <run> <identity-ref.png>` from `prompts/shiro-poses/`, cut with `PACK_CHARACTER=shiro python3 scripts/mimi-pack/poses.py cut --run <run>`, then measure `anchor`, `head` and `contact` on a ruler sheet at native size (never on a scaled preview) and check with `poses.py sheet`. Finish with `poses.py outline`: it writes each pose's `hit` polygon, the figure's outline that takes the pointer. Without it the whole image rectangle is clickable, and only while she rests.

## 7. QA checklist before shipping a pack

- [ ] `bun test ./src/renderer/pet/ ./src/main/computer-use/stage-model.test.ts` passes. The bundled pack is parsed by `character-pack.test.ts`.
- [ ] In `scale-check.png`, every move's feet are on the floor and heads match the idle frame.
- [ ] No green fringe on ears or tail. Re-run despill, or regenerate the row.
- [ ] Mirrored `right` moves still read as the same character.
- [ ] On a real machine, composite the real app screenshot with the overlay (the probe in the design doc §11). Check that the character sits on field corners, stands on button baselines, and its label clears the control.

## 8. Known gaps

- **Contact timing.** The contact frame plays after the character arrives, and real input usually lands earlier: execution never waits for presentation. True contact sync needs the proxy to announce an action before forwarding its input and allow a bounded lead time.
- **Window transitions.** Entrances and exits between windows (the clip's "carry the switch") are not implemented. A cross-display trip still hops.
- **Props by meaning.** Props such as scissors or a stamp would be extra moves bound to new actions. The execution events do not carry that meaning yet.
