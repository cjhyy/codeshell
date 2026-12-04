import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { streamAuthorizedDownload } from "./http-authorized-download.js";

function sink() {
  const received: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      received.push(chunk.toString());
      done();
    },
  });
  return { output, received };
}

test("a burst of download data shares one authorization window", async () => {
  const input = new PassThrough();
  const { output, received } = sink();
  let checks = 0;
  const download = streamAuthorizedDownload(input, output, async () => {
    checks++;
  });
  for (let index = 0; index < 128; index++) input.write("x");
  input.end();
  await download;
  expect(received.join("")).toBe("x".repeat(128));
  expect(checks).toBeLessThan(4);
});

test("an idle renewal holds subsequent bytes until its decision and closes a denied download", async () => {
  const input = new PassThrough();
  const { output, received } = sink();
  let markChecking!: () => void;
  const checking = new Promise<void>((resolve) => {
    markChecking = resolve;
  });
  let deny!: () => void;
  const decision = new Promise<void>((resolve) => {
    deny = resolve;
  });
  let count = 0;
  const finished = streamAuthorizedDownload(input, output, async () => {
    if (++count === 1) return;
    markChecking();
    await decision;
    throw new Error("Access revoked");
  }).then(
    () => "sent",
    () => "closed",
  );
  input.write("first");
  await checking;
  input.write("later");
  await new Promise<void>((done) => setImmediate(done));
  expect(received).toEqual(["first"]);
  deny();
  expect(await finished).toBe("closed");
  expect(received).toEqual(["first"]);
  expect(input.destroyed).toBe(true);
  expect(output.destroyed).toBe(true);
});
