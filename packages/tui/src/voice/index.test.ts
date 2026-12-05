import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dictate } from "./index.js";

test("dictation rejects invalid durations before opening a microphone", async () => {
  for (const seconds of [0, 61, 1.5, Infinity]) {
    await expect(dictate(".", seconds, new AbortController().signal, () => {})).rejects.toThrow(
      "1 to 60",
    );
  }
});

test.skipIf(process.platform === "win32")(
  "capture uploads the fixture WAV to the configured provider and removes temporary audio",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cs-voice-fixture-"));
    const temp = join(root, "tmp");
    const bin = join(root, "bin");
    const previousPath = process.env.PATH,
      previousTemp = process.env.TMPDIR;
    // PCM WAV containing 12 silent mono samples at 16 kHz.
    const bytes = Buffer.from(
      "UklGRjwAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YRgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      "base64",
    );
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (
          new URL(req.url).pathname !== "/v1/audio/transcriptions" ||
          req.headers.get("authorization") !== "Bearer fixture-key"
        )
          return new Response(null, { status: 404 });
        const form = await req.formData();
        const file = form.get("file") as File;
        seen.push(
          String(form.get("model")),
          file.type,
          Buffer.from(await file.arrayBuffer()).toString("hex"),
        );
        return Response.json({ text: " fixture words " });
      },
    });
    try {
      await Promise.all([mkdir(bin), mkdir(temp), mkdir(join(root, ".code-shell"))]);
      await writeFile(
        join(root, ".code-shell", "settings.json"),
        JSON.stringify({
          credentials: [
            {
              id: "voice-credential",
              catalogId: "openai-transcribe",
              apiKey: "fixture-key",
              baseUrl: server.url.origin + "/v1",
            },
          ],
          modelConnections: [
            {
              id: "voice-fixture",
              catalogId: "openai-transcribe",
              tag: "audio",
              credentialId: "voice-credential",
              model: "whisper-1",
            },
          ],
          defaults: { audio: "voice-fixture" },
        }),
      );
      // Only these owned recorders are on PATH. Neither touches an audio device.
      await writeFile(join(root, "fixture.wav"), bytes);
      for (const program of ["arecord", "sox"]) {
        await writeFile(
          join(bin, program),
          `#!/bin/sh\nfor arg do case "$arg" in */recording.wav) /bin/cp "${root}/fixture.wav" "$arg" || exit 1 ;; esac; done\n`,
          { mode: 0o700 },
        );
      }
      process.env.PATH = bin;
      process.env.TMPDIR = temp;
      const status: string[] = [];
      const words = await dictate(root, 1, new AbortController().signal, (s) => status.push(s));
      expect(words).toBe("fixture words");
      expect(seen).toEqual([
        "whisper-1",
        expect.stringMatching(/^audio\/(?:x-)?wav$/),
        bytes.toString("hex"),
      ]);
      expect(status[0]).toContain(server.url.origin);
      expect(await readdir(temp)).toEqual([]);
      expect(await readFile(join(root, "fixture.wav"))).toEqual(bytes);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTemp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTemp;
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);
