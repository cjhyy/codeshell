import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMobileMimiSettings } from "./mobile-mimi-settings.js";
import type { MimiPresenceSnapshot } from "../shared/mimi-presence.js";
import type { ImGatewayStatus } from "./im-gateway-service.js";

test("phone edits share desktop settings, preserve concurrent siblings and validate every field", async () => {
  const oldHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "mimi-mobile-"));
  const dir = join(home, ".code-shell");
  mkdirSync(dir);
  const file = join(dir, "settings.json");
  const initial = {
    privateToken: "never return",
    pet: { personalization: { userProfile: "saved" }, notifications: { maxPerHour: 11 } },
  };
  writeFileSync(file, JSON.stringify(initial));
  process.env.HOME = home;
  const changed: string[] = [];
  const presence: MimiPresenceSnapshot = {
    visible: false,
    mode: "docked",
    size: 200,
    appearance: "mimi-sprite",
    effectiveMode: "docked",
    movingAvailable: true,
    shown: null,
    previewing: false,
  };
  const gateway: ImGatewayStatus = {
    running: false,
    configPath: "private",
    configExists: false,
    channels: [],
    channelStatuses: [],
    recentActivity: [],
    wechatConnected: false,
  };
  const api = createMobileMimiSettings({
    presence: {
      snapshot: () => presence,
      async set(patch) {
        Object.assign(presence, patch);
        return true;
      },
    },
    controls: () => undefined,
    gateway: { status: async () => gateway, start: async () => gateway, stop: async () => gateway },
    changed: async (field) => {
      changed.push(field);
    },
  });
  const allow = async () => {};
  const put = (id: string, expected: unknown, value: unknown) =>
    api.update({ id, expected, value }, allow);
  try {
    expect(JSON.stringify(await api.read())).not.toContain("private");
    expect(await put("personalization.responseLanguage", "", "中文")).toBeUndefined();
    expect(await put("personalization.responseLanguage", "", "English")).toMatchObject({
      status: 409,
    });
    expect(await put("notifications.quietHours.start", "23:00", "25:00")).toMatchObject({
      status: 400,
    });
    expect(await put("notifications.quietHours.start", "23:00", "22:30")).toBeUndefined();
    expect(await put("notifications.openHosts", "", "https://bad.invalid/path")).toMatchObject({
      status: 400,
    });
    expect(await put("notifications.maxPerHour", 11, 999)).toMatchObject({ status: 400 });
    expect(await put("__proto__.unsafe", undefined, true)).toMatchObject({ status: 400 });
    expect(await put("presence.appearance", "mimi-sprite", "shiro-sprite")).toBeUndefined();
    expect(presence.appearance).toBe("shiro-sprite");
    expect(await put("chatModelKey", "", "desktop-model")).toBeUndefined();
    expect(await put("chatModelKey", "desktop-model", "")).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      privateToken: initial.privateToken,
      pet: {
        personalization: { userProfile: "saved", responseLanguage: "中文" },
        notifications: { maxPerHour: 11, quietHours: { start: "22:30", end: "08:30" } },
      },
    });
    expect(JSON.parse(readFileSync(file, "utf8")).pet).not.toHaveProperty("chatModelKey");
    await expect(
      api.update({ id: "presence.visible", expected: false, value: true }, async () => {
        throw new Error("revoked");
      }),
    ).rejects.toThrow("revoked");
    expect(presence.visible).toBe(false);
    expect(changed).toEqual([
      "personalization.responseLanguage",
      "notifications.quietHours.start",
      "chatModelKey",
      "chatModelKey",
    ]);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});
