import { describe, expect, test, beforeEach } from "bun:test";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import {
  _resetGuests,
  activeGuestForBucket,
  focusGuestForBucket,
  listGuestsForBucket,
  registerGuest,
  registerSessionBucket,
  activeGuestForSession,
  browserPartitionForBucket,
  forgetSession,
  rememberAttachedGuest,
  partitionForSession,
  registeredPartitionForBucket,
  registerAttachedGuestMetadata,
  sessionIdsForBucket,
} from "./active-guest.js";
import { createSessionPanelTabs } from "../browser-runtime/session-tabs.js";
import { HTML_PREVIEW_PARTITION } from "../../shared/html-preview.js";

class FakeGuest extends EventEmitter {
  destroyed = false;
  focused = 0;
  constructor(
    readonly id: number,
    private readonly url: string,
    private readonly title: string,
  ) {
    super();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  getURL(): string {
    return this.url;
  }
  getTitle(): string {
    return this.title;
  }
  focus(): void {
    this.focused += 1;
    this.emit("focus");
  }
  destroy(): void {
    this.destroyed = true;
    this.emit("destroyed");
  }
}

function guest(id: number, url: string, title: string): WebContents {
  return new FakeGuest(id, url, title) as unknown as WebContents;
}

describe("bucket-aware browser guest registry", () => {
  beforeEach(() => _resetGuests());

  test("tracks active guest independently per bucket and per session", () => {
    const a = guest(1, "https://a.example/", "A");
    const b = guest(2, "https://b.example/", "B");
    registerSessionBucket(
      "session-a",
      "repo::session-a",
      browserPartitionForBucket("repo::session-a"),
    );
    registerSessionBucket(
      "session-b",
      "repo::session-b",
      browserPartitionForBucket("repo::session-b"),
    );
    registerGuest({
      guest: a,
      bucket: "repo::session-a",
      partition: browserPartitionForBucket("repo::session-a"),
      engineSessionId: "session-a",
      source: "panel",
    });
    registerGuest({
      guest: b,
      bucket: "repo::session-b",
      partition: browserPartitionForBucket("repo::session-b"),
      engineSessionId: "session-b",
      source: "panel",
    });

    b.emit("focus");

    expect(activeGuestForBucket("repo::session-a")?.guest).toBe(a);
    expect(activeGuestForBucket("repo::session-b")?.guest).toBe(b);
    expect(activeGuestForSession("session-a")?.guest).toBe(a);
    expect(partitionForSession("session-a")).toBe(browserPartitionForBucket("repo::session-a"));
    expect(sessionIdsForBucket("repo::session-a")).toEqual(["session-a"]);
    expect(sessionIdsForBucket("missing")).toEqual([]);
  });

  test("uses an in-memory partition for Quick Chat and releases its registry mapping", () => {
    const bucket = "__quick_chat__::qchat-owned";
    const partition = browserPartitionForBucket(bucket);
    // Non-persistent: a quick chat's browser state must not outlive the window.
    expect(partition.startsWith("persist:")).toBe(false);
    registerSessionBucket("qchat-owned", bucket, partition);
    expect(partitionForSession("qchat-owned")).toBe(partition);

    forgetSession("qchat-owned");

    expect(partitionForSession("qchat-owned")).toBeNull();
    expect(registeredPartitionForBucket(bucket)).toBeNull();
  });

  test("tab listing and focusing are constrained to the requested bucket", () => {
    const a = guest(11, "https://a.example/", "A");
    const b = guest(22, "https://b.example/", "B");
    registerGuest({
      guest: a,
      bucket: "bucket-a",
      partition: browserPartitionForBucket("bucket-a"),
      source: "panel",
    });
    registerGuest({
      guest: b,
      bucket: "bucket-b",
      partition: browserPartitionForBucket("bucket-b"),
      source: "panel",
    });

    expect(listGuestsForBucket("bucket-a")).toEqual([
      { tabId: "11", url: "https://a.example/", title: "A", active: true },
    ]);
    expect(focusGuestForBucket("bucket-a", "22")).toBe(false);
    expect(activeGuestForBucket("bucket-a")?.guest).toBe(a);
    expect(focusGuestForBucket("bucket-b", "22")).toBe(true);
    expect((b as unknown as FakeGuest).focused).toBe(1);
  });

  test("destroying a guest only clears that bucket's active pointer", () => {
    const a = guest(31, "https://a.example/", "A");
    const b = guest(32, "https://b.example/", "B");
    registerGuest({
      guest: a,
      bucket: "bucket-a",
      partition: browserPartitionForBucket("bucket-a"),
      source: "panel",
    });
    registerGuest({
      guest: b,
      bucket: "bucket-b",
      partition: browserPartitionForBucket("bucket-b"),
      source: "panel",
    });

    (a as unknown as FakeGuest).destroy();

    expect(activeGuestForBucket("bucket-a")).toBeNull();
    expect(activeGuestForBucket("bucket-b")?.guest).toBe(b);
  });

  test("rejects a renderer guest registration with a mismatched partition", () => {
    const a = guest(41, "https://a.example/", "A");
    expect(() =>
      registerGuest({
        guest: a,
        bucket: "bucket-a",
        partition: "persist:browser:other",
        source: "panel",
      }),
    ).toThrow(/partition/i);
    expect(activeGuestForBucket("bucket-a")).toBeNull();
  });

  test("registers renderer metadata only after an authoritative attach from the same window", () => {
    const a = guest(51, "https://a.example/", "A");
    rememberAttachedGuest({
      guest: a,
      windowId: 7,
      partition: browserPartitionForBucket("bucket-a"),
    });
    registerAttachedGuestMetadata({
      guestId: 51,
      windowId: 7,
      bucket: "bucket-a",
      partition: browserPartitionForBucket("bucket-a"),
      source: "panel",
    });

    expect(activeGuestForBucket("bucket-a")?.guest).toBe(a);
  });

  // Every tab of the panel is listed for the agent; only the selected one is
  // the tab the user is viewing.
  test("a tab the user is not viewing is listed without becoming the viewed one", () => {
    const bucket = "bucket-a";
    const partition = browserPartitionForBucket(bucket);
    const viewed = guest(52, "https://viewed.example/", "Viewed");
    const hidden = guest(53, "https://hidden.example/", "Hidden");
    for (const tab of [viewed, hidden])
      rememberAttachedGuest({ guest: tab, windowId: 7, partition });
    registerAttachedGuestMetadata({ guestId: 52, windowId: 7, bucket, partition });
    registerAttachedGuestMetadata({ guestId: 53, windowId: 7, bucket, partition, active: false });

    expect(listGuestsForBucket(bucket)).toEqual([
      { tabId: "52", url: "https://viewed.example/", title: "Viewed", active: true },
      { tabId: "53", url: "https://hidden.example/", title: "Hidden", active: false },
    ]);

    // The user selects the hidden tab: the renderer registers it again as viewed.
    registerAttachedGuestMetadata({ guestId: 53, windowId: 7, bucket, partition });
    expect(activeGuestForBucket(bucket)?.guest).toBe(hidden);
    // A later page load in the tab they left never takes it back.
    registerAttachedGuestMetadata({ guestId: 52, windowId: 7, bucket, partition, active: false });
    expect(activeGuestForBucket(bucket)?.guest).toBe(hidden);

    // With the viewed tab closed, the remaining one is the only candidate.
    (hidden as unknown as FakeGuest).destroy();
    expect(activeGuestForBucket(bucket)?.guest).toBe(viewed);
  });

  test("a hidden tab that registers first is replaced by the viewed one", () => {
    const bucket = "bucket-a";
    const partition = browserPartitionForBucket(bucket);
    const hidden = guest(54, "https://hidden.example/", "Hidden");
    const viewed = guest(55, "https://viewed.example/", "Viewed");
    for (const tab of [hidden, viewed])
      rememberAttachedGuest({ guest: tab, windowId: 7, partition });
    registerAttachedGuestMetadata({ guestId: 54, windowId: 7, bucket, partition, active: false });
    expect(activeGuestForBucket(bucket)?.guest).toBe(hidden);
    registerAttachedGuestMetadata({ guestId: 55, windowId: 7, bucket, partition });
    expect(activeGuestForBucket(bucket)?.guest).toBe(viewed);
  });

  // A local .html page is an ordinary tab of the panel, in the isolated preview
  // partition; it never becomes the bucket's login jar.
  test("a local page tab is one of the bucket's tabs without redefining its partition", () => {
    const bucket = "bucket-a";
    const partition = browserPartitionForBucket(bucket);
    registerSessionBucket("session-a", bucket, partition);
    const web = guest(56, "https://web.example/", "Web");
    const page = guest(57, `cshtml://${"c".repeat(32)}/index.html`, "Page");
    rememberAttachedGuest({ guest: web, windowId: 7, partition });
    rememberAttachedGuest({ guest: page, windowId: 7, partition: HTML_PREVIEW_PARTITION });
    registerAttachedGuestMetadata({ guestId: 56, windowId: 7, bucket, partition, active: false });
    registerAttachedGuestMetadata({
      guestId: 57,
      windowId: 7,
      bucket,
      partition: HTML_PREVIEW_PARTITION,
    });

    expect(activeGuestForSession("session-a")?.guest).toBe(page);
    expect(activeGuestForSession("session-a")?.partition).toBe(HTML_PREVIEW_PARTITION);
    expect(listGuestsForBucket(bucket).map((tab) => tab.tabId)).toEqual(["56", "57"]);
    expect(registeredPartitionForBucket(bucket)).toBe(partition);
    expect(partitionForSession("session-a")).toBe(partition);
    // The preview partition is not a login jar a session can be bound to.
    expect(() => registerSessionBucket("session-b", bucket, HTML_PREVIEW_PARTITION)).toThrow(
      /partition/i,
    );
  });

  test("rejects renderer-forged guest ids, owner windows, partitions, and session rebinds", () => {
    const a = guest(61, "https://a.example/", "A");
    expect(() =>
      registerAttachedGuestMetadata({
        guestId: 999,
        windowId: 1,
        bucket: "bucket-a",
        partition: browserPartitionForBucket("bucket-a"),
      }),
    ).toThrow(/not attached|different window/);

    rememberAttachedGuest({
      guest: a,
      windowId: 1,
      partition: browserPartitionForBucket("bucket-a"),
    });
    expect(() =>
      registerAttachedGuestMetadata({
        guestId: 61,
        windowId: 2,
        bucket: "bucket-a",
        partition: browserPartitionForBucket("bucket-a"),
      }),
    ).toThrow(/different window/);
    expect(() =>
      registerAttachedGuestMetadata({
        guestId: 61,
        windowId: 1,
        bucket: "bucket-a",
        partition: "persist:browser:other",
      }),
    ).toThrow(/partition/i);

    registerSessionBucket("session-a", "bucket-a", browserPartitionForBucket("bucket-a"));
    const b = guest(62, "https://b.example/", "B");
    rememberAttachedGuest({
      guest: b,
      windowId: 1,
      partition: browserPartitionForBucket("bucket-b"),
    });
    expect(() =>
      registerAttachedGuestMetadata({
        guestId: 62,
        windowId: 1,
        bucket: "bucket-b",
        partition: browserPartitionForBucket("bucket-b"),
        engineSessionId: "session-a",
      }),
    ).toThrow(/session bucket mismatch/);
    expect(activeGuestForBucket("bucket-a")).toBeNull();
    expect(activeGuestForBucket("bucket-b")).toBeNull();
  });
});

describe("session ↔ bucket mapping (renderer authorization seam)", () => {
  test("lists every session sharing a bucket, and nothing for an unknown one", () => {
    // sessionIdsForBucket authorizes renderer browser operations, so both the
    // positive and the empty answer are security-relevant.
    registerSessionBucket("s-1", "proj::b1");
    registerSessionBucket("s-2", "proj::b1");
    registerSessionBucket("s-3", "proj::b2");
    expect(sessionIdsForBucket("proj::b1").sort()).toEqual(["s-1", "s-2"]);
    expect(sessionIdsForBucket("proj::b2")).toEqual(["s-3"]);
    expect(sessionIdsForBucket("proj::never")).toEqual([]);
    expect(sessionIdsForBucket(undefined)).toEqual([]);
    forgetSession("s-1");
    forgetSession("s-2");
    forgetSession("s-3");
  });

  test("rebinding a session moves it out of its old bucket", () => {
    registerSessionBucket("s-move", "proj::from");
    registerSessionBucket("s-move", "proj::to");
    expect(sessionIdsForBucket("proj::from")).toEqual([]);
    expect(sessionIdsForBucket("proj::to")).toEqual(["s-move"]);
    forgetSession("s-move");
  });

  test("forgetting one session keeps the bucket's other members addressable", () => {
    registerSessionBucket("s-a", "proj::shared");
    registerSessionBucket("s-b", "proj::shared");
    forgetSession("s-a");
    expect(sessionIdsForBucket("proj::shared")).toEqual(["s-b"]);
    expect(partitionForSession("s-b")).toBe(browserPartitionForBucket("proj::shared"));
    forgetSession("s-b");
  });

  test("the partition mapping survives until the last session leaves", () => {
    // forgetSession drops the partition only when nothing references the
    // bucket any more; dropping it early would strand a live guest.
    registerSessionBucket("s-x", "proj::last");
    registerSessionBucket("s-y", "proj::last");
    forgetSession("s-x");
    expect(partitionForSession("s-y")).toBe(browserPartitionForBucket("proj::last"));
    forgetSession("s-y");
  });

  test("forgetting an unknown session is a no-op", () => {
    expect(() => forgetSession("never-registered")).not.toThrow();
  });
});

describe("the panel tabs of a Session's browser", () => {
  beforeEach(() => _resetGuests());

  function register(sessionId: string, bucket: string, page: WebContents, source?: "popout") {
    const partition = browserPartitionForBucket(bucket);
    registerSessionBucket(sessionId, bucket, partition);
    registerGuest({ guest: page, bucket, partition, engineSessionId: sessionId, source });
  }

  test("lists only the Session's own tabs, with where they live and which one is in view", () => {
    register("s-mine", "repo::mine", guest(11, "https://mail.example/", "Mail"));
    register("s-mine", "repo::mine", guest(12, "https://docs.example/", "Docs"), "popout");
    register("s-other", "repo::other", guest(21, "https://bank.example/", "Bank"));
    const tabs = createSessionPanelTabs();

    expect(tabs.list("s-mine")).toEqual([
      {
        tabId: "11",
        url: "https://mail.example/",
        title: "Mail",
        active: false,
        status: "open",
        placement: "panel",
      },
      {
        tabId: "12",
        url: "https://docs.example/",
        title: "Docs",
        active: false,
        status: "open",
        placement: "window",
        focused: true,
      },
    ]);
    expect(tabs.focusedGuestId("s-mine")).toBe(12);
    expect(tabs.guestIdFor("s-mine", "11")).toBe(11);
    // Another conversation's tab, and ids that are not tab ids, do not resolve.
    expect(tabs.guestIdFor("s-mine", "21")).toBeUndefined();
    expect(tabs.guestIdFor("s-mine", "background")).toBeUndefined();
    expect(tabs.guestIdFor("s-unknown", "11")).toBeUndefined();
    expect(tabs.list("s-unknown")).toEqual([]);
  });

  test("opening a page resolves with the tab the panel put it in", async () => {
    register("s-open", "repo::open", guest(31, "https://old.example/", "Old"));
    const sent: Array<[string, string, string]> = [];
    let afterSend: () => void = () => {};
    let accept = true;
    let clock = 0;
    const tabs = createSessionPanelTabs({
      send: (sessionId, bucket, url) => {
        sent.push([sessionId, bucket, url]);
        if (accept) afterSend();
        return accept;
      },
      sleep: async () => {
        clock += 100;
      },
      now: () => clock,
      timeoutMs: 300,
    });

    // The usual case: the panel opens a new tab.
    afterSend = () => register("s-open", "repo::open", guest(32, "https://new.example/", "New"));
    expect(await tabs.open("s-open", "https://new.example/")).toBe(32);
    expect(sent).toEqual([["s-open", "repo::open", "https://new.example/"]]);

    // No window can show the panel, or it never opens: no tab, and no guess.
    accept = false;
    expect(await tabs.open("s-open", "https://x.example/")).toBeUndefined();
    accept = true;
    afterSend = () => {};
    expect(await tabs.open("s-open", "https://x.example/")).toBeUndefined();
    expect(await tabs.open("s-unknown", "https://x.example/")).toBeUndefined();
  });

  test("a lone blank panel tab that is reused for the page counts as the opened tab", async () => {
    const blank = guest(41, "about:blank", "");
    register("s-blank", "repo::blank", blank);
    const tabs = createSessionPanelTabs({
      send: () => {
        (blank as unknown as { url: string }).url = "https://shop.example/cart";
        return true;
      },
      sleep: async () => {},
      now: () => 0,
      timeoutMs: 300,
    });
    expect(await tabs.open("s-blank", "https://shop.example/cart")).toBe(41);
  });
});
