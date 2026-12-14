import { describe, expect, test } from "bun:test";
import { translate } from "./translate";
import { messages } from "./dict";

describe("translate", () => {
  test("names the Onodera and Misaka theme cards in both languages", () => {
    expect(translate("zh", "settingsX.appearance.pack.onodera")).toBe("小野寺小咲 · Sweet Promise");
    expect(translate("en", "settingsX.appearance.pack.onodera")).toBe(
      "Kosaki Onodera · Sweet Promise",
    );
    expect(translate("zh", "settingsX.appearance.pack.misaka")).toBe("御坂美琴 · Electric Promise");
    expect(translate("en", "settingsX.appearance.pack.misaka")).toBe(
      "Mikoto Misaka · Electric Promise",
    );
  });
  test("hits the requested language", () => {
    expect(translate("en", "common.cancel")).toBe("Cancel");
    expect(translate("zh", "common.cancel")).toBe("取消");
  });

  test("falls back to zh when the en entry is missing", () => {
    // Craft a dict where en lacks a key that zh has.
    const partial = {
      zh: { only: { zh: "仅中文" } },
      en: {},
    } as unknown as typeof messages;
    expect(translate("en", "only.zh", undefined, partial)).toBe("仅中文");
  });

  test("falls back to the raw key when neither language has it", () => {
    expect(translate("en", "does.not.exist")).toBe("does.not.exist");
    expect(translate("zh", "totally.unknown.key")).toBe("totally.unknown.key");
  });

  test("interpolates {name} placeholders", () => {
    expect(translate("en", "greeting.hello", { name: "Ada" })).toBe("Hello, Ada");
    expect(translate("zh", "greeting.hello", { name: "小红" })).toBe("你好,小红");
  });

  test("interpolates numeric params and stringifies them", () => {
    const dict = {
      zh: { count: { n: "共 {n} 项" } },
      en: { count: { n: "{n} items" } },
    } as unknown as typeof messages;
    expect(translate("en", "count.n", { n: 3 }, dict)).toBe("3 items");
  });

  test("formats external runtime launch arguments in both languages", () => {
    for (const count of [0, 1, 3]) {
      const key = count === 1 ? "runtimeSettings.argumentsOne" : "runtimeSettings.arguments";
      expect(translate("zh", key, { count })).toBe(
        `${count} 个启动参数，请在本地描述文件核对参数内容。`,
      );
      expect(translate("en", key, { count })).toBe(
        count === 1
          ? "1 launch argument. Review its contents in the local description file."
          : `${count} launch arguments. Review their contents in the local description file.`,
      );
    }
  });

  test("leaves unknown placeholders intact", () => {
    const dict = {
      zh: { x: { y: "{a} 和 {b}" } },
      en: {},
    } as unknown as typeof messages;
    expect(translate("zh", "x.y", { a: "甲" }, dict)).toBe("甲 和 {b}");
  });

  test("does not interpolate when no params are given", () => {
    expect(translate("en", "greeting.hello")).toBe("Hello, {name}");
  });

  test("a non-leaf (intermediate) key falls through to the raw key", () => {
    // "common" is an object, not a string leaf.
    expect(translate("en", "common")).toBe("common");
  });
});
