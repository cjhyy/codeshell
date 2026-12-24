import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { focusOrganizeFromSettings } from "@cjhyy/code-shell-pet/browser";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import { PetNoticeLedger } from "../pet/pet-notice-ledger.js";
import { parsePetNotificationSettings } from "../pet/pet-notice-settings.js";
import { createPetProactive } from "../pet/pet-proactive.js";
import { PetProactiveStateStore } from "../pet/pet-proactive-state.js";
import { ruleScheduleKey } from "../pet/pet-rule-schedule.js";
import { PetRuleStore, type SystemScheduleNoticeRule } from "../pet/pet-rule-store.js";
import { createFocusOrganizer } from "./focus-organize.js";

const HOUR = 60 * 60_000;
/** 2023-11-15 22:30 UTC, the default time. */
const NIGHT = Date.UTC(2023, 10, 15, 22, 30);

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "focus-organize-schedule-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("an occurrence while 整理 is running joins that run instead of starting another", async () => {
  let clock = NIGHT - HOUR;
  const organize = { enabled: true };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = new FocusLogStore(join(dir, "focus"), { now: () => clock });
  const permit = () => new Int32Array(new SharedArrayBuffer(4));
  const asked: string[] = [];
  const focus = createFocusOrganizer({
    log: async (call) => store.run(call, permit()) as never,
    digests: async () => {
      await gate;
      return {
        segments: [
          {
            session: "claude:s1",
            source: "claude",
            day: "2023-11-15",
            title: "修登录",
            prompts: ["帮我修登录"],
            reply: "修好了",
            state: "done",
            partial: false,
            from: NIGHT - 2 * HOUR,
            to: NIGHT - HOUR,
          },
        ],
        left: 0,
        sources: { claude: { enabled: true }, codex: { enabled: true } },
      };
    },
    models: () => ({
      channel: "api",
      models: [
        async ({ user }) => {
          asked.push(user);
          const question = JSON.parse(user) as {
            segments: Array<{ ref: string; day: string }>;
          };
          return JSON.stringify({
            records: question.segments.map((row) => ({
              ref: row.ref,
              item: null,
              text: "修好了登录",
            })),
            days: [{ day: "2023-11-15", text: "修好了登录" }],
          });
        },
      ],
    }),
    changed: () => undefined,
    now: () => clock,
    timeoutMs: 1_000,
  });
  const settings = parsePetNotificationSettings({});
  const rules = new PetRuleStore({ path: join(dir, "rules.json"), now: () => clock });
  const proactive = createPetProactive({
    rules,
    state: new PetProactiveStateStore(join(dir, "proactive.json")),
    ledger: new PetNoticeLedger({ path: join(dir, "notices.json"), now: () => clock }),
    tasks: () => [],
    sessions: () => [],
    pending: () => [],
    wasSessionViewedSince: () => false,
    settings: () => settings,
    onSettingsChange: () => () => undefined,
    submit: async () => {
      throw Error("an organize sends no notice");
    },
    models: [],
    now: () => clock,
    timezoneOffsetMin: () => 0,
    timezone: () => "UTC",
    log: () => undefined,
    focusOrganize: () => focusOrganizeFromSettings({ pet: { focus: { organize } } }),
    organizeFocus: (trigger) => focus.start(trigger),
  });
  await proactive.start();
  const rule = rules.get("system-focus-organize") as SystemScheduleNoticeRule;
  clock = NIGHT;
  // The owner pressed 「整理」 just before the occurrence.
  const manual = focus.start("manual");
  const scheduled = proactive.fire(rule, {
    occurrence: NIGHT,
    deadline: NIGHT + HOUR,
    key: ruleScheduleKey(rule.id, rule.version, NIGHT),
  });
  release();
  const [run, outcome] = await Promise.all([manual, scheduled]);
  expect(run).toMatchObject({ status: "done", trigger: "manual", sessions: 1, records: 1 });
  expect(outcome).toEqual({ status: "notified", detail: "已整理 1 个会话，记下 1 条记录。" });
  expect(asked).toHaveLength(1);
  expect(focus.status()).toEqual({ state: "idle", last: run });
  proactive.dispose();
});
