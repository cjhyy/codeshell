import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { readBoundedFile } from "../panels/bounded-file-read.js";

export const MAX_ONE_SHOT_ATTACHMENT_BYTES = 64 * 1024;

/** The runner's optional text attachment, or undefined when absent, irregular or oversized. */
export async function readOneShotAttachment(
  path: string,
): Promise<{ name: "output.txt"; text: string } | undefined> {
  return open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK).then(
    async (handle) => {
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_ONE_SHOT_ATTACHMENT_BYTES) return undefined;
        // Read until end of file in chunks; a short read is not the end. Bytes are
        // counted before decoding, so a multibyte character never splits or slips past the cap.
        const bytes = await readBoundedFile(handle, MAX_ONE_SHOT_ATTACHMENT_BYTES);
        if (bytes) return { name: "output.txt" as const, text: bytes.toString("utf8") };
      } finally {
        await handle.close();
      }
    },
    () => undefined,
  );
}
