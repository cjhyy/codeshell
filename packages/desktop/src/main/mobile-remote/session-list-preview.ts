import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { readTranscriptLastMessage } from "@cjhyy/code-shell-core/internal";
import { transcriptUserDisplay } from "@cjhyy/code-shell-web";

const PREVIEW_CHARS = 120;
const PREVIEW_CONCURRENCY = 8;

/**
 * One-line previews for a phone session-list page: the newest user or
 * assistant text of each Session, read from its transcript tail only. A
 * Session whose transcript is missing or unreadable is simply absent.
 */
export async function readSessionListPreviews(
  sessionIds: readonly string[],
  root: string = sessionsRoot(),
): Promise<Map<string, string>> {
  const previews = new Map<string, string>();
  const queue = sessionIds.filter((id) => id && !/[\\/]/.test(id) && id !== "." && id !== "..");
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const id = queue[next++]!;
      const message = await readTranscriptLastMessage(join(root, id, "transcript.jsonl"), {
        maxChars: PREVIEW_CHARS,
        userText: (data) => transcriptUserDisplay(data).text,
      });
      if (message) previews.set(id, message.text);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PREVIEW_CONCURRENCY, queue.length) }, () => worker()),
  );
  return previews;
}
