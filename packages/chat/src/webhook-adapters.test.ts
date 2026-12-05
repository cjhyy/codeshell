import { describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PUBLIC } from "@microsoft/teams.api";
import type { App } from "@microsoft/teams.apps";
import { TeamsAdapter } from "./teams.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ChannelMessage } from "./channel.js";
import { LineAdapter } from "./line.js";
import { WhatsAppAdapter } from "./whatsapp.js";

describe("webhook adapters", () => {
  test("Teams requires the configured bot identity and does not dispatch anonymous messages", async () => {
    expect(() => new TeamsAdapter({ appId: "", appPassword: "secret" })).toThrow("identity");
    expect(() => new TeamsAdapter({ appId: "app", appPassword: "" })).toThrow("identity");
    expect(
      () => new TeamsAdapter({ appId: "app", appPassword: "secret", appType: "SingleTenant" }),
    ).toThrow("tenant ID");
    const adapter = new TeamsAdapter({ appId: "app", appPassword: "secret" });
    const response = fakeResponse();
    let handled = false;
    await adapter.handleWebhook(
      fakeRequest(Buffer.from('{"type":"message"}'), "POST", adapter.webhookPath),
      response.value,
      async () => {
        handled = true;
      },
      1024,
    );
    expect(response.statusCode()).toBe(401);
    expect(handled).toBe(false);
  });

  test("Teams routes concurrent signed messages and replies to their original activities", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keys = createServer((request, response) => {
      if (request.url !== "/keys") {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", use: "sig", alg: "RS256" }],
        }),
      );
    });
    await new Promise<void>((resolve) => keys.listen(0, "127.0.0.1", resolve));
    try {
      const appId = "bot-fixture";
      const serviceUrl = "https://teams.example.invalid/amer/";
      const adapter = new TeamsAdapter({ appId, appPassword: "fixture" });
      const { app } = adapter as unknown as { app: App };
      await app.server.initialize({
        credentials: app.credentials,
        cloud: {
          ...PUBLIC,
          openIdMetadataUrl: `http://127.0.0.1:${(keys.address() as AddressInfo).port}/openidconfiguration`,
        },
      });
      const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
      const data = [
        encode({ alg: "RS256", kid: "test" }),
        encode({
          iss: PUBLIC.tokenIssuer,
          aud: appId,
          serviceurl: serviceUrl,
          exp: Math.floor(Date.now() / 1000) + 60,
        }),
      ].join(".");
      const authorization = `Bearer ${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
      const replies: { url: string; body: any }[] = [];
      app.api.http.post = (async (url: string, body: unknown) => {
        replies.push({ url, body });
      }) as typeof app.api.http.post;
      let entered!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const messages: ChannelMessage[] = [];
      async function post(id: string) {
        const activity = {
          type: "message",
          channelId: "msteams",
          id,
          serviceUrl,
          locale: "en-US",
          recipient: { id: appId },
          from: { id: id + "-sender" },
          conversation: { id: "room:1", conversationType: "personal" },
          text: "<at>Bot</at> hello <at>Ada</at>",
          entities: [
            { type: "mention", mentioned: { id: appId }, text: "<at>Bot</at>" },
            { type: "mention", mentioned: { id: "ada" }, text: "<at>Ada</at>" },
          ],
        };
        const response = fakeResponse();
        await adapter.handleWebhook(
          fakeRequest(Buffer.from(JSON.stringify(activity)), "POST", adapter.webhookPath, {
            authorization,
          }),
          response.value,
          async (message) => {
            messages.push(message);
            if (id === "first") {
              entered();
              await released;
            }
            await adapter.send(message.target, { text: id });
          },
          4096,
        );
        expect(response.statusCode()).toBe(200);
      }
      const first = post("first");
      await Promise.race([
        firstEntered,
        first.then(() => {
          throw new Error("first handler did not run");
        }),
      ]);
      try {
        await post("second");
      } finally {
        release();
        await first;
      }
      expect(messages.map(({ messageId, text }) => [messageId, text])).toEqual([
        ["first", "hello <at>Ada</at>"],
        ["second", "hello <at>Ada</at>"],
      ]);
      for (const { url, body } of replies) {
        expect(url).toBe(serviceUrl + "v3/conversations/room%3A1/activities/" + body.text);
        expect(body).toMatchObject({
          replyToId: body.text,
          from: { id: appId },
          recipient: { id: body.text + "-sender" },
          locale: "en-US",
        });
      }
      expect(replies.map(({ body }) => body.text)).toEqual(["second", "first"]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        keys.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("LINE validates the raw-body signature before dispatching a text message", async () => {
    const body = Buffer.from(
      JSON.stringify({
        events: [
          {
            type: "message",
            source: { groupId: "group-1", userId: "user-1" },
            message: { type: "text", text: "/status" },
          },
        ],
      }),
    );
    const signature = createHmac("sha256", "line-secret").update(body).digest("base64");
    const adapter = new LineAdapter({
      channel: "line",
      channelSecret: "line-secret",
      channelAccessToken: "line-token",
      allowedTargetIds: ["group-1"],
      allowedUserIds: ["user-1"],
    });
    const response = fakeResponse();
    const messages: ChannelMessage[] = [];

    await adapter.handleWebhook(
      fakeRequest(body, "POST", "/webhooks/line", { "x-line-signature": signature }),
      response.value,
      async (message) => {
        messages.push(message);
      },
      1024,
    );
    await Promise.resolve();

    expect(response.statusCode()).toBe(200);
    expect(messages).toEqual([
      {
        channel: "line",
        target: "group-1",
        senderId: "user-1",
        isDirectMessage: false,
        text: "/status",
      },
    ]);
  });

  test("LINE rejects a forged signature without dispatching", async () => {
    const adapter = new LineAdapter({
      channel: "line",
      channelSecret: "line-secret",
      channelAccessToken: "line-token",
      allowedTargetIds: ["user-1"],
      allowedUserIds: [],
    });
    const response = fakeResponse();
    let handled = false;
    await adapter.handleWebhook(
      fakeRequest(Buffer.from('{"events":[]}'), "POST", "/webhooks/line", {
        "x-line-signature": "forged",
      }),
      response.value,
      async () => {
        handled = true;
      },
      1024,
    );
    expect(response.statusCode()).toBe(401);
    expect(handled).toBe(false);
  });

  test("LINE exposes image content lazily after webhook admission", async () => {
    const body = Buffer.from(
      JSON.stringify({
        events: [
          {
            type: "message",
            source: { userId: "user-1" },
            message: { id: "image-1", type: "image" },
          },
        ],
      }),
    );
    const signature = createHmac("sha256", "line-secret").update(body).digest("base64");
    let downloads = 0;
    const adapter = new LineAdapter(
      {
        channelSecret: "line-secret",
        channelAccessToken: "line-token",
      },
      async (_url, init) => {
        downloads += 1;
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer line-token");
        return new Response(Uint8Array.from([7, 8, 9]));
      },
    );
    const messages: ChannelMessage[] = [];

    await adapter.handleWebhook(
      fakeRequest(body, "POST", "/webhooks/line", { "x-line-signature": signature }),
      fakeResponse().value,
      async (message) => void messages.push(message),
      2_048,
    );

    expect(messages[0]).toMatchObject({ text: "", attachments: [{ kind: "image" }] });
    expect(downloads).toBe(0);
    expect(await messages[0]!.attachments![0]!.load()).toEqual(Uint8Array.from([7, 8, 9]));
    expect(downloads).toBe(1);
  });

  test("LINE keeps native buttons within template limits and links the rest as text", async () => {
    const payloads: Array<{ to: string; messages: Array<Record<string, any>> }> = [];
    const adapter = new LineAdapter(
      { channelSecret: "line-secret", channelAccessToken: "line-token" },
      async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        return new Response("{}");
      },
    );
    const longUrl = `https://example.test/${"a".repeat(1_000)}`;

    await adapter.send("user-1", {
      text: "ready",
      button: { text: "L".repeat(20), url: "https://example.test/doc" },
    });
    await adapter.send("user-1", {
      text: "ready",
      button: { text: "L".repeat(21), url: "https://example.test/doc" },
    });
    await adapter.send("user-1", { text: "ready", button: { text: "Open", url: longUrl } });

    expect(payloads[0]!.messages[1]!.template.actions).toEqual([
      { type: "uri", label: "L".repeat(20), uri: "https://example.test/doc" },
    ]);
    expect(payloads[1]!.messages).toEqual([
      { type: "text", text: "ready" },
      { type: "text", text: `${"L".repeat(21)}\nhttps://example.test/doc` },
    ]);
    expect(payloads[2]!.messages).toEqual([
      { type: "text", text: "ready" },
      { type: "text", text: `Open\n${longUrl}` },
    ]);
  });

  test("WhatsApp verifies Meta's challenge token", async () => {
    const adapter = new WhatsAppAdapter(baseWhatsAppConfig());
    const response = fakeResponse();
    await adapter.handleWebhook(
      fakeRequest(
        Buffer.alloc(0),
        "GET",
        "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-secret&hub.challenge=abc123",
      ),
      response.value,
      async () => undefined,
      1024,
    );
    expect(response.statusCode()).toBe(200);
    expect(response.body()).toBe("abc123");
  });

  test("WhatsApp sends the pairing URL as a CTA button", async () => {
    let requestBody: any;
    const adapter = new WhatsAppAdapter(baseWhatsAppConfig(), async (_url, init) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response("{}", { status: 200 });
    });
    await adapter.send("8613800000000", {
      text: "隧道已开启",
      button: { text: "打开手机遥控", url: "https://pair.example/#token" },
    });

    expect(requestBody.interactive.type).toBe("cta_url");
    expect(requestBody.interactive.action.parameters.url).toBe("https://pair.example/#token");
  });

  test("WhatsApp lazily resolves inbound media IDs through Graph", async () => {
    const body = Buffer.from(
      JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: "wamid-1",
                      from: "8613800000000",
                      type: "image",
                      image: { id: "media-1", mime_type: "image/jpeg", caption: "look" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    const signature = `sha256=${createHmac("sha256", "wa-app-secret").update(body).digest("hex")}`;
    const requests: string[] = [];
    const adapter = new WhatsAppAdapter(baseWhatsAppConfig(), async (url, init) => {
      requests.push(String(url));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer wa-token");
      if (
        String(url).startsWith("https://graph.facebook.com/") &&
        String(url).endsWith("/media-1")
      ) {
        return Response.json({ url: "https://lookaside.example/media-1" });
      }
      return new Response(Uint8Array.from([4, 5, 6]));
    });
    const messages: ChannelMessage[] = [];

    await adapter.handleWebhook(
      fakeRequest(body, "POST", "/webhooks/whatsapp", {
        "x-hub-signature-256": signature,
      }),
      fakeResponse().value,
      async (message) => void messages.push(message),
      4_096,
    );

    expect(messages[0]).toMatchObject({
      text: "look",
      attachments: [{ id: "media-1", kind: "image" }],
    });
    expect(requests).toHaveLength(0);
    expect(await messages[0]!.attachments![0]!.load()).toEqual(Uint8Array.from([4, 5, 6]));
    expect(requests).toHaveLength(2);
  });

  test("WhatsApp uploads and sends an outbound document", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const adapter = new WhatsAppAdapter(baseWhatsAppConfig(), async (url, init) => {
      calls.push({ url: String(url), body: init?.body });
      return String(url).endsWith("/media")
        ? Response.json({ id: "uploaded-1" })
        : Response.json({ messages: [{ id: "sent-1" }] });
    });

    await adapter.send("8613800000000", {
      text: "report",
      attachments: [
        {
          kind: "file",
          name: "report.pdf",
          mimeType: "application/pdf",
          data: Uint8Array.from([1, 2]),
        },
      ],
    });

    expect(calls[0]?.url).toEndWith("/media");
    expect(calls[0]?.body).toBeInstanceOf(FormData);
    const sent = JSON.parse(String(calls[1]?.body));
    expect(sent).toMatchObject({
      type: "document",
      document: { id: "uploaded-1", filename: "report.pdf", caption: "report" },
    });
  });
});

function baseWhatsAppConfig() {
  return {
    channel: "whatsapp" as const,
    accessToken: "wa-token",
    appSecret: "wa-app-secret",
    verifyToken: "verify-secret",
    phoneNumberId: "phone-number-id",
    apiVersion: "v25.0",
    allowedTargetIds: ["8613800000000"],
    allowedUserIds: [],
  };
}

function fakeRequest(
  body: Buffer,
  method: string,
  url: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  const request = Readable.from(body.length ? [body] : []) as unknown as IncomingMessage;
  request.method = method;
  request.url = url;
  request.headers = headers;
  return request;
}

function fakeResponse(): {
  value: ServerResponse;
  statusCode: () => number;
  body: () => string;
} {
  let statusCode = 0;
  let body = "";
  const response = {
    headersSent: false,
    set statusCode(value: number) {
      statusCode = value;
    },
    get statusCode() {
      return statusCode;
    },
    setHeader: () => response,
    end: (value?: string | Buffer) => {
      body = value === undefined ? "" : String(value);
      response.headersSent = true;
      return response;
    },
  };
  return {
    value: response as unknown as ServerResponse,
    statusCode: () => statusCode,
    body: () => body,
  };
}
