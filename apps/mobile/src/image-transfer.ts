export type ImageProgress = (fraction: number) => void;

/** Use streaming only for an interactive, bounded image read. Some native
 * transports only expose arrayBuffer(); those keep an indeterminate spinner. */
export async function readImageBody(
  response: Response,
  length: number,
  signal?: AbortSignal,
  progress?: ImageProgress,
): Promise<ArrayBuffer> {
  signal?.throwIfAborted();
  if (!progress || !length || !response.body?.getReader) return response.arrayBuffer();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(length);
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  let offset = 0;
  let last = -1;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (offset + value.byteLength > length) throw new RangeError("Image length exceeded");
      bytes.set(value, offset);
      offset += value.byteLength;
      const percent = Math.floor((100 * offset) / length);
      if (percent !== last) progress(percent / 100);
      last = percent;
    }
    return offset === length ? bytes.buffer : bytes.buffer.slice(0, offset);
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/** One mounted conversation, no disk writes. The caller discards this object
 * on identity, workspace or conversation change, and clears it on revocation. */
export class ImageMemory {
  private readonly entries = new Map<string, string>();
  private size = 0;
  constructor(private readonly limit = 24 * 1024 * 1024) {}
  peek(key: string) {
    return this.entries.get(key);
  }
  get(key: string) {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }
  forget(key: string) {
    this.size -= this.entries.get(key)?.length ?? 0;
    this.entries.delete(key);
  }
  keep(key: string, uri: string) {
    this.forget(key);
    if (uri.length > this.limit) return;
    this.entries.set(key, uri);
    this.size += uri.length;
    while (this.size > this.limit || this.entries.size > 12)
      this.forget(this.entries.keys().next().value!);
  }
  clear() {
    this.entries.clear();
    this.size = 0;
  }
}
