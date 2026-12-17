import { describe, expect, test } from "bun:test";
import { TelegramAdapter } from "./telegram.js";

describe("TelegramAdapter", () => {
  test("maps updates into the channel abstraction and advances the offset", async () => {
    const abort = new AbortController();
    const calls: Array<{ url: string; body: any }> = [];
    const adapter = new TelegramAdapter(baseConfig(), {
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 41,
              message: { text: "/status", chat: { id: -1001 }, from: { id: 7 } },
            },
          ],
        });
      },
    });

    const received: string[] = [];
    await adapter.run(async (message) => {
      received.push(`${message.target}:${message.senderId}:${message.text}`);
      abort.abort();
    }, abort.signal);

    expect(received).toEqual(["-1001:7:/status"]);
    expect(calls[0]?.url).toContain("/botsecret/getUpdates");
    expect(calls[0]?.body.allowed_updates).toEqual(["message"]);
  });

  test("sends a URL inline keyboard with the pairing link", async () => {
    let body: any;
    const adapter = new TelegramAdapter(baseConfig(), {
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ ok: true, result: {} });
      },
    });
    await adapter.send("123", {
      text: "ready",
      button: { text: "open", url: "https://demo.trycloudflare.com/mobile?pairing=x" },
    });
    expect(body.chat_id).toBe("123");
    expect(body.reply_markup.inline_keyboard[0][0].url).toContain("pairing=x");
  });

  test("sends generated images through Telegram sendPhoto", async () => {
    let endpoint = "";
    let form: FormData | undefined;
    const adapter = new TelegramAdapter(baseConfig(), {
      fetch: async (url, init) => {
        endpoint = String(url);
        form = init?.body as FormData;
        return Response.json({ ok: true, result: {} });
      },
    });

    await adapter.send("123", {
      text: "",
      attachments: [
        {
          kind: "image",
          name: "comic.png",
          mimeType: "image/png",
          data: Uint8Array.from([1, 2, 3]),
        },
      ],
    });

    expect(endpoint).toEndWith("/botsecret/sendPhoto");
    expect(form?.get("chat_id")).toBe("123");
    const photo = form?.get("photo") as File;
    expect(photo.name).toBe("comic.png");
    expect(photo.type).toBe("image/png");
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(Uint8Array.from([1, 2, 3]));
  });

  test("sends ordinary files through Telegram sendDocument", async () => {
    let endpoint = "";
    let form: FormData | undefined;
    const adapter = new TelegramAdapter(baseConfig(), {
      fetch: async (url, init) => {
        endpoint = String(url);
        form = init?.body as FormData;
        return Response.json({ ok: true, result: {} });
      },
    });

    await adapter.send("123", {
      text: "",
      attachments: [
        {
          kind: "file",
          name: "report.pdf",
          mimeType: "application/pdf",
          data: Uint8Array.from([4, 5, 6]),
        },
      ],
    });

    expect(endpoint).toEndWith("/botsecret/sendDocument");
    const document = form?.get("document") as File;
    expect(document.name).toBe("report.pdf");
    expect(document.type).toBe("application/pdf");
  });

  test.each([
    ["audio", "audio/mpeg", "song.mp3", "sendAudio", "audio"],
    ["video", "video/mp4", "clip.mp4", "sendVideo", "video"],
  ] as const)(
    "sends %s attachments through Telegram native media",
    async (kind, mimeType, name, method, field) => {
      let endpoint = "";
      let form: FormData | undefined;
      const adapter = new TelegramAdapter(baseConfig(), {
        fetch: async (url, init) => {
          endpoint = String(url);
          form = init?.body as FormData;
          return Response.json({ ok: true, result: {} });
        },
      });

      await adapter.send("123", {
        text: "",
        attachments: [{ kind, name, mimeType, data: Uint8Array.from([1, 2]) }],
      });

      expect(endpoint).toEndWith(`/botsecret/${method}`);
      expect((form?.get(field) as File).name).toBe(name);
    },
  );

  test("redacts the bot token from polling failures", async () => {
    const abort = new AbortController();
    const logs: string[] = [];
    const adapter = new TelegramAdapter(baseConfig(), {
      fetch: async () => {
        throw new Error("request to /botsecret/getUpdates failed");
      },
      sleep: async () => abort.abort(),
      log: (message) => logs.push(message),
    });

    await adapter.run(async () => undefined, abort.signal);
    expect(logs[0]).toContain("[REDACTED]");
    expect(logs[0]).not.toContain("secret");
  });

  test("backs off to 30 seconds without acknowledging a repeatedly rejected update", async () => {
    const batch = [textUpdate(41)];
    const { attempts, offsets, sleeps } = await runPolls(Array(7).fill(batch));

    expect(attempts).toEqual([41, 41, 41, 41, 41, 41, 41]);
    expect(offsets).toEqual(Array(7).fill(undefined));
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  test("advances only after acceptance and restarts backoff for the next update", async () => {
    const first = textUpdate(41);
    const { attempts, offsets, sleeps } = await runPolls(
      [[first], [first], [textUpdate(42)]],
      (_id, poll) => poll === 2,
    );

    expect(attempts).toEqual([41, 41, 42]);
    expect(offsets).toEqual([undefined, undefined, 42]);
    expect(sleeps).toEqual([1_000, 1_000]);
  });

  test("stops a batch at the first rejection and retries from the last accepted offset", async () => {
    const batch = [40, 41, 42].map(textUpdate);
    const { attempts, offsets, sleeps } = await runPolls(
      [batch, batch.slice(1), batch.slice(1), batch.slice(2)],
      (id, poll) => id === 40 || (id === 41 && poll === 3),
    );

    expect(attempts).toEqual([40, 41, 41, 41, 42, 42]);
    expect(offsets).toEqual([undefined, 41, 41, 42]);
    expect(sleeps).toEqual([1_000, 2_000, 1_000, 2_000]);
  });

  test("keeps delivery backoff independent of intervening polling failures", async () => {
    const batch = [textUpdate(41)];
    const failure = new Error("offline");
    const polls = [batch, failure, failure, batch, batch];
    const { attempts, offsets, sleeps, readiness } = await runPolls(polls);

    expect(attempts).toEqual([41, 41, 41]);
    expect(offsets).toEqual(Array(5).fill(undefined));
    expect(readiness).toEqual([true, false, false, true, true]);
    expect(sleeps).toEqual([1_000, 1_000, 2_000, 2_000, 4_000]);
  });

  test("resets polling backoff after a successful empty poll", async () => {
    const failure = new Error("offline");
    const { attempts, sleeps, readiness } = await runPolls([failure, failure, [], failure]);

    expect(attempts).toEqual([]);
    expect(readiness).toEqual([false, false, true, false]);
    expect(sleeps).toEqual([1_000, 2_000, 1_000]);
  });

  test("keeps the pending update across an empty poll and stops on cancellation during backoff", async () => {
    const batch = [textUpdate(41)];
    const { attempts, offsets, sleeps } = await runPolls([batch, [], batch]);

    expect(attempts).toEqual([41, 41]);
    expect(offsets).toEqual([undefined, undefined, undefined]);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  test("resets delivery backoff after skipping a stale or unsupported retry", async () => {
    const first = textUpdate(41);
    const stale = { ...first, message: { ...first.message, date: 100 } };
    for (const skipped of [stale, { update_id: 41 }]) {
      const { attempts, offsets, sleeps } = await runPolls([[first], [skipped], [textUpdate(42)]]);

      expect(attempts).toEqual([41, 42]);
      expect(offsets).toEqual([undefined, undefined, 42]);
      expect(sleeps).toEqual([1_000, 1_000]);
    }
  });

  test("does not replay stale control commands after a polling restart", async () => {
    const abort = new AbortController();
    let handled = 0;
    const adapter = new TelegramAdapter(baseConfig(), {
      now: () => 1_000_000,
      maxMessageAgeMs: 60_000,
      fetch: async () => {
        abort.abort();
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 99,
              message: { text: "/open", date: 100, chat: { id: 123 }, from: { id: 123 } },
            },
          ],
        });
      },
    });

    await adapter.run(async () => {
      handled++;
    }, abort.signal);
    expect(handled).toBe(0);
  });

  test("exposes Telegram media lazily and downloads it only after dispatch", async () => {
    const abort = new AbortController();
    const requested: string[] = [];
    const adapter = new TelegramAdapter(baseConfig(), {
      fetch: async (url) => {
        requested.push(String(url));
        if (String(url).endsWith("/getUpdates")) {
          return Response.json({
            ok: true,
            result: [
              {
                update_id: 5,
                message: {
                  message_id: 9,
                  caption: "inspect",
                  chat: { id: 123 },
                  from: { id: 7 },
                  document: {
                    file_id: "file-secret",
                    file_unique_id: "stable-file",
                    file_name: "notes.txt",
                    mime_type: "text/plain",
                    file_size: 3,
                  },
                },
              },
            ],
          });
        }
        if (String(url).endsWith("/getFile")) {
          return Response.json({ ok: true, result: { file_path: "docs/notes.txt" } });
        }
        if (String(url).includes("/file/botsecret/docs/notes.txt")) {
          return new Response(Uint8Array.from([1, 2, 3]), {
            headers: { "content-length": "3" },
          });
        }
        throw new Error(`unexpected request ${url}`);
      },
    });
    await adapter.run(async (message) => {
      expect(message.text).toBe("inspect");
      expect(message.attachments?.[0]).toMatchObject({
        id: "stable-file",
        kind: "file",
        name: "notes.txt",
      });
      expect(requested.some((url) => url.includes("/getFile"))).toBe(false);
      expect(await message.attachments![0]!.load()).toEqual(Uint8Array.from([1, 2, 3]));
      abort.abort();
    }, abort.signal);
  });
});

function textUpdate(id: number) {
  return {
    update_id: id,
    message: { message_id: id, text: "/status", chat: { id: 123 }, from: { id: 7 } },
  };
}

async function runPolls(
  polls: (Array<{ update_id: number }> | Error)[],
  accept: (id: number, poll: number) => boolean = () => false,
) {
  const abort = new AbortController();
  let pollCount = 0;
  const offsets: Array<number | undefined> = [];
  const attempts: number[] = [];
  const sleeps: number[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const readiness: boolean[] = [];
  const adapter = new TelegramAdapter(baseConfig(), {
    now: () => 1_000_000,
    fetch: async (_url, init) => {
      const poll = polls[pollCount++];
      if (poll === undefined) {
        abort.abort();
        throw new Error("unexpected extra poll");
      }
      offsets.push(JSON.parse(String(init?.body)).offset);
      signals.push(init?.signal);
      if (poll instanceof Error) throw poll;
      return Response.json({ ok: true, result: poll });
    },
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      signals.push(signal);
      // Cancel during the final retry delay. No further poll should be sent.
      if (pollCount === polls.length) {
        abort.abort();
        signal.throwIfAborted();
      }
    },
  });

  await adapter.run(
    async ({ messageId }) => {
      const id = Number(messageId);
      attempts.push(id);
      if (!accept(id, pollCount)) throw new Error("inbox full");
    },
    abort.signal,
    { ready: () => readiness.push(true), unavailable: () => readiness.push(false) },
  );

  expect(pollCount).toBe(polls.length);
  expect(signals.every((signal) => signal === abort.signal)).toBe(true);
  return { attempts, offsets, sleeps, readiness };
}

function baseConfig() {
  return {
    channel: "telegram" as const,
    botToken: "secret",
    allowedTargetIds: ["123"],
    allowedUserIds: [],
    apiBaseUrl: "https://api.telegram.org",
  };
}
