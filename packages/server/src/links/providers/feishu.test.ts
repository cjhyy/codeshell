import { expect, test } from "bun:test";
import { feishuSheetProvider } from "./feishu.js";

const target = { spreadsheet_token: "fixture_sheet", range: "abc123!A1:B4", values: ["Ready", 3] };
test("uses the reviewed Feishu append and exact range reads without forwarding the token", async () => {
  const posts: unknown[] = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://open.feishu.cn");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture-secret");
    if (init.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      expect(url.pathname).toEndWith("/fixture_sheet/values_append");
      return Response.json({ code: 0, data: { updates: { updatedRange: "abc123!A5:B5" } } });
    }
    expect(init.method).toBe("GET");
    expect(decodeURIComponent(url.pathname)).toEndWith("/fixture_sheet/values/abc123!A5:B5");
    return Response.json({
      code: 0,
      data: { valueRange: { range: "abc123!A5:B5", values: [["Ready", 3]] } },
    });
  }) as typeof fetch;
  const run = (id: string, params: Record<string, unknown>) =>
    feishuSheetProvider.actions
      .find((action) => action.id === id)!
      .execute({ token: "fixture-secret", params, fetchImpl });
  expect(await run("append_row", target)).toEqual({ range: "abc123!A5:B5" });
  expect(posts).toEqual([{ valueRange: { range: "abc123!A1:B4", values: [["Ready", 3]] } }]);
  expect(
    await run("verify_row", { spreadsheet_token: target.spreadsheet_token, range: "abc123!A5:B5" }),
  ).toEqual({ range: "abc123!A5:B5", values: [["Ready", 3]] });
  await expect(run("append_row", { ...target, values: ["=1+1", 3] })).rejects.toThrow("plain text");
});
