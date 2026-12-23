import { expect, test } from "bun:test";
import { mobileWorkbench } from "./workbench.js";

test("legacy Quick Chat never reads or imports an old phone transcript", async () => {
  const unexpected = () => {
    throw Error("no service should be invoked");
  };
  const route = mobileWorkbench({
    windows: new Set(),
    list: unexpected,
    externalSessions: unexpected,
    recentSessions: unexpected,
    chat: unexpected,
    chatLog: unexpected,
  });
  for (const method of ["GET", "POST"]) {
    let status: number | undefined;
    let body: string | undefined;
    const request = {
      url: "/api/v1/mobile-workbench/quick-chat",
      method,
      [Symbol.asyncIterator]: unexpected,
    };
    const response = {
      writeHead(code: number) {
        status = code;
      },
      end(value: string) {
        body = value;
      },
    };
    expect(await route(request as never, response as never, {} as never)).toBe(true);
    expect(status).toBe(404);
    expect(JSON.parse(body!).error).toContain("主会话");
  }
});
