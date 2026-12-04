import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

const RECHECK_MS = 250;

/** Keep the authenticated stream live while idle, and stop passing bytes while
 * a renewal is pending. Each download owns its timer and authority. */
export async function streamAuthorizedDownload(
  source: Readable,
  response: Writable,
  authorize: () => Promise<void>,
): Promise<void> {
  let expires = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let closed = false;

  function renew(): Promise<void> {
    if (pending) return pending;
    clearTimeout(timer);
    pending = authorize()
      .then(() => {
        if (closed) return;
        expires = performance.now() + RECHECK_MS;
        timer = setTimeout(() => {
          void renew().catch(() => {
            if (!closed) {
              source.destroy();
              response.destroy();
            }
          });
        }, RECHECK_MS);
        timer.unref();
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  try {
    await renew();
    const gate = new Transform({
      transform(chunk, _encoding, done) {
        if (!pending && performance.now() < expires) done(null, chunk);
        else renew().then(() => done(null, chunk), done);
      },
    });
    await pipeline(source, gate, response);
  } finally {
    closed = true;
    clearTimeout(timer);
    source.destroy();
  }
}
