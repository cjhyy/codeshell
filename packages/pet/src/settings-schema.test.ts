import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SettingsSchema as CoreSettingsSchema,
  settingsJsonSchema,
  writeSettingsSchemaFile,
} from "@cjhyy/code-shell-core";
import { PetSettingsSchema } from "./settings-schema.js";

const SettingsSchema = CoreSettingsSchema.extend({ pet: PetSettingsSchema });

describe("pet settings (Mimi global-view external-session visibility)", () => {
  it("keeps stored preferences when Core runs without the Pet extension", () => {
    const pet = {
      externalSessions: { visible: { codex: true } },
      futureSetting: { enabled: true },
    };
    expect(CoreSettingsSchema.parse({ pet }).pet).toEqual(pet);
    const extended = settingsJsonSchema({ pet: PetSettingsSchema }) as {
      definitions: { CodeShellSettings: { properties: Record<string, unknown> } };
    };
    expect(extended.definitions.CodeShellSettings.properties).toHaveProperty("pet");
    expect(extended.definitions.CodeShellSettings.properties).toHaveProperty("permissions");
  });

  it("writes the Pet fields in the editor schema alongside the Core fields", () => {
    const directory = mkdtempSync(join(tmpdir(), "codeshell-pet-schema-"));
    try {
      const fields = { pet: PetSettingsSchema };
      const path = writeSettingsSchemaFile(join(directory, "config"), fields);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual(settingsJsonSchema(fields));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("pet external-session toggles default to false and validate booleans", () => {
    const parsed = SettingsSchema.parse({});
    expect(parsed.pet).toEqual({ memoryAutoExtract: true });
    expect(
      SettingsSchema.parse({ pet: { externalSessions: { visible: { codex: true } } } }).pet
        ?.externalSessions?.visible.codex,
    ).toBe(true);
  });

  it("keeps the delegated Work Session permission mode and drops unknown values", () => {
    for (const mode of ["inherit", "auto", "ask"]) {
      expect(
        SettingsSchema.parse({ pet: { delegatedPermissionMode: mode } }).pet
          ?.delegatedPermissionMode,
      ).toBe(mode);
    }
    // Absent (= inherit) stays absent; a bad value never rejects the file.
    expect(SettingsSchema.parse({}).pet?.delegatedPermissionMode).toBeUndefined();
    const parsed = SettingsSchema.parse({
      pet: { delegatedPermissionMode: "bypass", memoryAutoExtract: false },
    });
    expect(parsed.pet?.delegatedPermissionMode).toBeUndefined();
    expect(parsed.pet?.memoryAutoExtract).toBe(false);
  });

  it("accepts bounded Mimi-only personalization independently of agent settings", () => {
    const parsed = SettingsSchema.parse({
      pet: {
        personalization: {
          responseLanguage: "简体中文",
          userProfile: "叫我 Maki",
          communicationStyle: "亲切、简洁、直接",
          customInstructions: "工作汇报先说结论",
        },
      },
      agent: { responseLanguage: "English" },
    });

    expect(parsed.pet?.personalization).toEqual({
      responseLanguage: "简体中文",
      userProfile: "叫我 Maki",
      communicationStyle: "亲切、简洁、直接",
      customInstructions: "工作汇报先说结论",
    });
    expect(parsed.agent.responseLanguage).toBe("English");
  });

  it("keeps bounded notification preferences", () => {
    const notifications = {
      quietHours: { start: "22:30", end: "07:00", enabled: false },
      maxPerHour: 60,
      maxP0PerHour: 120,
      mergeWindowSec: 0,
      presenceIdleSec: 1_800,
      delegatedFromDesktop: "desktop",
    };
    expect(SettingsSchema.parse({ pet: { notifications } }).pet?.notifications).toEqual(
      notifications,
    );
    // null is the writer's "delete": it means the host default, not "off".
    expect(
      SettingsSchema.parse({ pet: { notifications: { quietHours: null } } }).pet?.notifications
        ?.quietHours,
    ).toBeUndefined();
    // Absent stays absent: defaults belong to the host, not the file.
    expect(SettingsSchema.parse({}).pet?.notifications).toBeUndefined();
  });

  it("drops out-of-range notification fields without rejecting the settings file", () => {
    const parsed = SettingsSchema.parse({
      agent: { responseLanguage: "English" },
      pet: {
        memoryAutoExtract: false,
        notifications: {
          quietHours: { start: "24:00", end: "08:00" },
          maxPerHour: 0,
          maxP0PerHour: 121,
          mergeWindowSec: 3_601,
          presenceIdleSec: 29,
          delegatedFromDesktop: "im",
        },
      },
    });
    expect(parsed.pet?.memoryAutoExtract).toBe(false);
    expect(parsed.agent.responseLanguage).toBe("English");
    expect(Object.values(parsed.pet?.notifications ?? {}).every((v) => v === undefined)).toBe(true);
    expect(
      SettingsSchema.parse({ pet: { notifications: { maxPerHour: 1.5 } } }).pet?.notifications
        ?.maxPerHour,
    ).toBeUndefined();
    expect(
      SettingsSchema.parse({ pet: { notifications: "loud" } }).pet?.notifications,
    ).toBeUndefined();
  });

  it("accepts a registrable notification domain while rejecting cookie prefix syntax", () => {
    const setting = (domain: string) =>
      PetSettingsSchema.parse({ notifications: { openHosts: [domain] } }).notifications?.openHosts;
    expect(setting("Jobs.Example.COM")).toEqual(["Jobs.Example.COM"]);
    expect(setting(".example.com")).toBeUndefined();
    expect(setting("github.io")).toBeUndefined();
  });

  it("keeps the briefs, heartbeat and digest slots, dropping bad parts one by one", () => {
    const proactive = {
      briefs: { morning: { enabled: true, time: "08:45" }, evening: { enabled: false } },
      heartbeat: { enabled: true, activeHours: { start: "10:00", end: "21:30" } },
      digestSlots: ["12:00", "18:00"],
    };
    expect(SettingsSchema.parse({ pet: { notifications: proactive } }).pet?.notifications).toEqual(
      proactive,
    );
    const parsed = SettingsSchema.parse({
      pet: {
        notifications: {
          maxPerHour: 5,
          briefs: { morning: { enabled: "yes", time: "9:00" }, evening: { time: "18:15" } },
          heartbeat: { enabled: true, activeHours: { start: "10:00", end: "26:00" } },
          digestSlots: ["12:00", "1200"],
        },
      },
    }).pet?.notifications;
    expect(parsed?.maxPerHour).toBe(5);
    // Each malformed leaf falls back on its own; the rest of the object is kept.
    expect(parsed?.briefs).toEqual({ morning: {}, evening: { time: "18:15" } });
    expect(parsed?.heartbeat).toEqual({ enabled: true });
    // A slot list is one value: any malformed slot (or more than six) drops the list.
    expect(parsed?.digestSlots).toBeUndefined();
    expect(
      SettingsSchema.parse({
        pet: {
          notifications: {
            digestSlots: ["01:00", "02:00", "03:00", "04:00", "05:00", "06:00", "07:00"],
          },
        },
      }).pet?.notifications?.digestSlots,
    ).toBeUndefined();
  });

  it("keeps Focus fields independent and marks a malformed model unavailable", () => {
    const organize = { enabled: true, time: "22:30", modelKey: "codex/gpt-6.1-sol" };
    expect(SettingsSchema.parse({ pet: { focus: { organize } } }).pet?.focus).toEqual({
      organize,
    });
    // Absent stays absent: off at 22:30, following Mimi, is the host's default.
    expect(SettingsSchema.parse({}).pet?.focus).toBeUndefined();
    const parsed = SettingsSchema.parse({
      pet: {
        memoryAutoExtract: false,
        focus: { organize: { enabled: "yes", time: "7:30", modelKey: " main" } },
      },
    }).pet;
    expect(parsed?.memoryAutoExtract).toBe(false);
    expect(parsed?.focus).toEqual({ organize: { modelKey: "" } });
    for (const modelKey of ["", "x".repeat(513), "main\n", 42]) {
      expect(
        SettingsSchema.parse({ pet: { focus: { organize: { enabled: true, modelKey } } } }).pet
          ?.focus?.organize,
      ).toEqual({ enabled: true, modelKey: "" });
    }
    expect(SettingsSchema.parse({ pet: { focus: "daily" } }).pet?.focus).toBeUndefined();
  });

  it.each([undefined, null, "claude-code/sonnet", "claude-code/sonnet ", "", 42])(
    "keeps the model setting state of %s independently of adjacent settings",
    (modelKey) => {
      const parsed = SettingsSchema.parse({
        pet: { chatModelKey: modelKey, focus: { organize: { modelKey, time: "19:15" } } },
      }).pet;
      const expected = modelKey == null || modelKey === "claude-code/sonnet" ? modelKey : "";
      expect(parsed?.chatModelKey).toBe(expected);
      expect(parsed?.focus?.organize?.modelKey).toBe(expected);
      expect(parsed?.focus?.organize?.time).toBe("19:15");
    },
  );

  it("preserves valid model keys even when their availability is unknown to the schema", () => {
    const chatModelKey = "external-runtime/codex-app-server/orchard/spark";
    expect(SettingsSchema.parse({ pet: { chatModelKey } }).pet?.chatModelKey).toBe(chatModelKey);
  });

  it("keeps a snooze end instant and drops a malformed one alone", () => {
    const until = Date.UTC(2026, 10, 12, 7, 0);
    expect(
      SettingsSchema.parse({ pet: { notifications: { snoozeUntil: until } } }).pet?.notifications,
    ).toEqual({ snoozeUntil: until });
    for (const bad of [-1, 0, 1.5, "soon", true]) {
      const parsed = SettingsSchema.parse({
        pet: { notifications: { maxPerHour: 4, snoozeUntil: bad } },
      }).pet?.notifications;
      expect(parsed?.snoozeUntil).toBeUndefined();
      expect(parsed?.maxPerHour).toBe(4);
    }
  });
});
