import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** Capture only the requested interval from the default input, in 16 kHz mono PCM. */
async function record(seconds: number, signal: AbortSignal): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "codeshell-dictation-"));
  const file = join(dir, "recording.wav");
  const candidates = [
    ...(process.platform === "linux"
      ? [
          {
            program: "arecord",
            args: [
              "-q",
              "-f",
              "S16_LE",
              "-r",
              "16000",
              "-c",
              "1",
              "-d",
              String(seconds),
              "-t",
              "wav",
              file,
            ],
          },
        ]
      : []),
    {
      program: "sox",
      args: [
        "-q",
        "-d",
        "-r",
        "16000",
        "-c",
        "1",
        "-b",
        "16",
        "-e",
        "signed-integer",
        file,
        "trim",
        "0",
        String(seconds),
      ],
    },
  ];
  try {
    for (const { program, args } of candidates) {
      signal.throwIfAborted();
      try {
        await execute(program, args, {
          signal,
          timeout: (seconds + 5) * 1000,
          maxBuffer: 65536,
          windowsHide: true,
        });
      } catch (error) {
        signal.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new Error(
          `Could not record from the default microphone with ${program}. Check its input device and microphone permission.`,
          { cause: error },
        );
      }
      const { size } = await stat(file);
      if (size <= 44 || size > seconds * 32000 + 65536)
        throw new Error("The microphone returned an empty or invalid recording.");
      return await readFile(file);
    }
    throw new Error(
      process.platform === "linux"
        ? "Install arecord (alsa-utils) or SoX to record from the microphone."
        : "Install SoX to record from the microphone.",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function dictate(
  cwd: string,
  seconds: number,
  signal: AbortSignal,
  status: (message: string) => void,
): Promise<string> {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60)
    throw new Error("Choose a duration from 1 to 60 seconds.");
  const { resolveTranscribeProvider, transcribe } = await import("@cjhyy/code-shell-core/internal");
  signal.throwIfAborted();
  const provider = resolveTranscribeProvider(cwd);
  if (!provider) throw new Error("Configure an audio transcription connection in settings first.");
  status(
    `Recording ${seconds}s for ${provider.model} at ${new URL(provider.creds.baseUrl).origin}. Use /voice cancel to discard.`,
  );
  const audio = await record(seconds, signal);
  signal.throwIfAborted();
  status("Transcribing the recording…");
  const result = await transcribe({
    audio,
    mimeType: "audio/wav",
    filename: "dictation.wav",
    model: provider.model,
    creds: provider.creds,
    signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
  });
  if (!result.ok) throw new Error(result.error);
  return result.text.trim();
}
