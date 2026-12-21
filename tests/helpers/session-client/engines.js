// The runner places this file next to a copy of the compiled package and
// the exact same captured transcript for the browser and Metro.
import { SessionClient } from "./dist/index.js";
import fixture from "./capture.json";

function invariant(value, label) {
  if (!value) throw Error(label);
}
function canonical(row) {
  if (Array.isArray(row)) return row.map(canonical);
  if (!row || typeof row !== "object") return row;
  const result = {};
  for (const k of Object.keys(row).sort()) result[k] = canonical(row[k]);
  return result;
}
function normalize({ watermark, items, turns, removed }) {
  return canonical({
    watermark,
    items,
    removed,
    turns: turns.map(({ items, itemsView, ...turn }) => turn),
  });
}
function reference(expected) {
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  expected.items.sort(
    (a, b) =>
      a.ordinal - b.ordinal || a.ordinalInFrame - b.ordinalInFrame || compare(a.itemId, b.itemId),
  );
  expected.turns.sort((a, b) => a.ordinal - b.ordinal || compare(a.turnId, b.turnId));
  return normalize(expected);
}
function equal(actual, expected, label) {
  const a = JSON.stringify(actual),
    b = JSON.stringify(expected);
  if (a === b) return;
  let i = 0;
  while (a[i] === b[i]) i++;
  throw Error(
    label + " at " + i + " " + a.slice(i - 40, i + 100) + " vs " + b.slice(i - 40, i + 100),
  );
}
async function run(sample, offline) {
  const { initial, partial, online, pages, rejoined, name } = sample;
  const released = [];
  let receiver,
    reads = 0,
    resuming = false,
    elapsed = 0;
  const client = new SessionClient({
    profile: "desktop",
    clock: {
      schedule() {
        throw Error("unexpected poll");
      },
    },
  });
  const bind = () =>
    client.connect(
      {
        listen(r) {
          receiver = r;
          return () => {};
        },
        async request(method, p) {
          if (method === "initialize") {
            equal(p.sessionVersions, [3], name);
            return fixture.hello;
          }
          if (method === "session-v2/sessions/unsubscribe") {
            released.push([p.hostId, p.subscriptionId]);
            return {};
          }
          invariant(
            p.hostId === initial.session.hostId && p.sessionId === initial.session.sessionId,
            name + " scope",
          );
          if (method === "session-v2/sessions/open") {
            invariant(!resuming, "unexpected reopen");
            return initial;
          }
          invariant(p.incarnation === initial.incarnation, name + " incarnation");
          if (method === "session-v2/sessions/changes") {
            invariant(elapsed === 30000 && reads < pages.length, name + " unexpected changes");
            invariant(
              p.since === (reads === 0 ? initial.watermark : pages[reads - 1].next),
              name + " cursor",
            );
            return pages[reads++];
          }
          invariant(method === "session-v2/sessions/subscribe", method);
          const stream = resuming ? rejoined : offline ? partial : online;
          invariant(
            p.since === (resuming ? sample.expected.watermark : initial.watermark),
            name + " subscribe",
          );
          invariant(
            stream.events[stream.events.length - 1]?.method === "session-v2/synchronized",
            name + " missing barrier",
          );
          const notices = offline && !resuming ? stream.events.slice(0, -1) : stream.events;
          for (const notice of notices) receiver.notice(notice);
          return stream.reply;
        },
      },
      "scope",
    );
  await bind();
  const view = await client.open(initial.session.sessionId);
  if (offline) {
    invariant(view.state.watermark === initial.watermark, name + " premature commit");
    const old = receiver;
    receiver.disconnected();
    equal(
      normalize(view.state),
      reference({
        turns: [...initial.turns],
        items: initial.turns.flatMap((t) => t.items ?? []),
        removed: [],
        watermark: initial.watermark,
      }),
      name + " uncommitted rows after disconnect",
    );
    elapsed += 30000;
    resuming = true;
    await bind();
    old.notice(partial.events[partial.events.length - 1]);
    invariant(reads === pages.length, name + " pages");
  }
  invariant(view.state.phase !== "failed" && !view.state.syncing, name + " incomplete");
  const state = normalize(view.state);
  client.dispose();
  const streams = offline ? [partial, rejoined] : [online];
  equal(
    released,
    streams.map((s) => [initial.session.hostId, s.reply.subscriptionId]),
    name + " cleanup",
  );
  return state;
}
async function replay() {
  invariant(
    fixture.recorded === 24 && fixture.scenarios === 28 && fixture.entries.length === 42,
    "matrix",
  );
  const results = [];
  for (const sample of fixture.entries) {
    const online = await run(sample, false),
      recovered = await run(sample, true),
      direct = reference(sample.expected);
    equal(online, direct, sample.name + " online");
    equal(recovered, direct, sample.name + " recovery");
    results.push({ name: sample.name, state: recovered });
  }
  return results;
}
replay().then(
  (results) => {
    globalThis.replayResult = JSON.stringify({ results });
  },
  (error) => {
    globalThis.replayResult = JSON.stringify({ error: String(error), stack: error.stack });
  },
);
