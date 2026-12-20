import { expect, test } from "bun:test";
import { smokeModelFetch } from "../scripts/fixtures/session-v3-smoke-transport.js";

const connection = {
  baseUrl: "https://model.invalid/v1",
  provider: "openai",
  model: "fixture",
};
const chat = connection.baseUrl + "/chat/completions";
const post = { method: "POST", body: JSON.stringify({ model: connection.model }) };

test("smoke refuses endpoint, protocol, method or model changes before sending", async () => {
  let sends = 0;
  const request = smokeModelFetch(
    connection,
    () => {},
    async () => {
      sends++;
      return new Response();
    },
  );
  for (const [url, init] of [
    ["https://other.invalid/v1/chat/completions", post],
    [connection.baseUrl + "/responses", post],
    [chat, { method: "GET" }],
    [chat, { ...post, body: JSON.stringify({ model: "another" }) }],
    [chat, { ...post, body: "malformed" }],
  ] as const) {
    await expect(request(url, init)).rejects.toThrow("Unexpected model request");
  }
  expect(sends).toBe(0);
});

test("smoke passes the original error to the SDK and reports only allowlisted fields", async () => {
  const events: string[] = [];
  const error = {
    type: "invalid_request_error",
    code: "invalid_api_key",
    message: "private server message",
  };
  const request = smokeModelFetch(
    connection,
    (line) => events.push(line),
    async (req) => {
      expect(req.redirect).toBe("error");
      expect(req.headers.get("authorization")).toBe("Bearer fixture");
      expect(await req.json()).toEqual({ model: "fixture" });
      return Response.json({ error }, { status: 401 });
    },
  );
  const response = await request(
    new Request(chat, {
      ...post,
      headers: { authorization: "Bearer fixture" },
    }),
  );
  expect(await response.json()).toEqual({ error });
  expect(events).toEqual(["chat HTTP 401 type=invalid_request_error code=invalid_api_key"]);
});

test("Responses preserves the protocol and suppresses untrusted provider fields", async () => {
  const events: string[] = [];
  const request = smokeModelFetch(
    { ...connection, baseUrl: connection.baseUrl + "/", openaiApi: "responses" },
    (line) => events.push(line),
    async () => Response.json({ error: { type: "private", code: "private" } }, { status: 400 }),
  );
  await request(connection.baseUrl + "/responses", post);
  expect(events).toEqual(["responses HTTP 400 type=unknown code=unknown"]);
});

test("smoke omits network error messages and untrusted causes", async () => {
  const events: string[] = [];
  const request = smokeModelFetch(
    connection,
    (line) => events.push(line),
    async () => {
      throw new Error("private detail", { cause: { code: "private" } });
    },
  );
  await expect(request(chat, post)).rejects.toThrow("private detail");
  expect(events).toEqual(["chat network=unknown"]);
});
