import { describe, expect, test } from "bun:test";
import { transcriptsReducer, type TranscriptsMap } from "./transcriptsReducer";

describe("system_notice", () => {
  test("lands only in its bucket and a repeated id is not duplicated", () => {
    let map: TranscriptsMap = {};
    const notice = {
      type: "system_notice" as const,
      bucket: "a",
      id: "profile-switch:m1",
      text: "x",
    };
    map = transcriptsReducer(map, notice);
    const once = map;
    map = transcriptsReducer(map, notice);
    expect(map).toBe(once);
    expect(map.a?.messages).toEqual([{ kind: "system", id: "profile-switch:m1", text: "x" }]);
    expect(map.b).toBeUndefined();
    map = transcriptsReducer(map, { ...notice, bucket: "b" });
    expect(map.b?.messages).toHaveLength(1);
    expect(map.a?.messages).toHaveLength(1);
  });
});
