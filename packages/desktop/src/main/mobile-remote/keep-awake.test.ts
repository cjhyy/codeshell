import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { bindMobileKeepAwake } from "./keep-awake.js";

function presence(initial: string[] = []) {
  return Object.assign(new EventEmitter(), { onlineDeviceIds: () => initial });
}

test("all paired devices share one native assertion until the last disconnect or shutdown", () => {
  const remote = presence();
  const starts: string[] = [];
  const stops: number[] = [];
  const release = bindMobileKeepAwake(
    remote,
    {
      start(mode) {
        starts.push(mode);
        return starts.length - 1;
      },
      stop(id) {
        stops.push(id);
      },
    },
    (error) => {
      throw error;
    },
  );
  expect(starts).toEqual([]);
  remote.emit("online-change", ["a"]);
  remote.emit("online-change", ["a", "b"]);
  remote.emit("online-change", ["b"]);
  expect(stops).toEqual([]);
  remote.emit("online-change", []);
  remote.emit("online-change", []);
  remote.emit("online-change", ["c"]);
  release();
  release();
  remote.emit("online-change", ["d"]);
  expect(starts).toEqual(["prevent-app-suspension", "prevent-app-suspension"]);
  expect(stops).toEqual([0, 1]);
  expect(remote.listenerCount("online-change")).toBe(0);
});

test("existing connections are observed on bind and a native failure leaves presence usable", () => {
  const remote = presence(["existing"]);
  const errors: unknown[] = [];
  const stops: number[] = [];
  const failure = Error("native power API unavailable");
  let attempts = 0;
  const release = bindMobileKeepAwake(
    remote,
    {
      start() {
        if (++attempts === 1) throw failure;
        return 7;
      },
      stop(id) {
        stops.push(id);
      },
    },
    (error) => errors.push(error),
  );
  expect(errors).toEqual([failure]);
  remote.emit("online-change", ["existing", "another"]);
  release();
  expect(stops).toEqual([7]);
});
