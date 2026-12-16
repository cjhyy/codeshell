import {
  mobileActivity,
  type MobileActivity,
  type SessionOutputPage,
} from "@cjhyy/code-shell-core/session-v2";

type Step = NonNullable<MobileActivity["steps"]>[number];
type Session = NonNullable<MobileActivity["sessions"]>[number];

// Only attach metadata to the matching page on the same authenticated link.
// Keep enough tool identifiers for the live window and a separate history page.
export class MobileActivityCache {
  private sessions = new Map<string, Session>();
  private steps = new Map<string, Step>();
  private media = new Map<string, NonNullable<MobileActivity["media"]>>();
  private live = new Map<string, boolean>();

  // SessionV2Reader keeps verified items when the same phone rejoins the same Host.
  // Keep only their immutable cursor-derived step identities, never old running flags.
  reconnect() {
    this.live.clear();
    this.sessions.clear();
  }

  observe(method: string, params: Record<string, unknown>, value: unknown) {
    const { hostId, projectId, sessionId } = params;
    const parsed = mobileActivity.safeParse(value);
    if (method === "session-v2/sessions/list") {
      if (!params.after) this.sessions.clear();
      for (const row of parsed.data?.sessions ?? [])
        this.sessions.set(JSON.stringify([hostId, projectId, row.sessionId]), row);
      return;
    }
    if (method !== "session-v2/sessions/readOutput") return;
    const scope = JSON.stringify([hostId, projectId, sessionId]);
    // Only a page before an explicit cursor is browsing older records.
    // An unbounded history request seeds the live window with the latest page.
    const history = params.history as { before?: string } | undefined;
    if (!history?.before) {
      this.live.delete(scope);
      if (parsed.data?.live !== undefined) this.live.set(scope, parsed.data.live);
      if (this.live.size > 32) this.live.delete(this.live.keys().next().value!);
    }
    const page = new Map<string, NonNullable<MobileActivity["media"]>>();
    for (const file of parsed.data?.media ?? []) {
      const key = JSON.stringify([scope, file.itemId]);
      const files = page.get(key) ?? [];
      files.push(file);
      page.set(key, files);
    }
    for (const [key, files] of page) {
      this.media.delete(key);
      this.media.set(key, files);
      if (this.media.size > 512) this.media.delete(this.media.keys().next().value!);
    }
    for (const step of parsed.data?.steps ?? []) {
      const key = JSON.stringify([scope, step.itemId]);
      this.steps.delete(key);
      this.steps.set(key, step);
      if (this.steps.size > 1024) this.steps.delete(this.steps.keys().next().value!);
    }
  }

  row<T extends { hostId: string; projectId: string; sessionId: string }>(row: T) {
    const activity = this.sessions.get(JSON.stringify([row.hostId, row.projectId, row.sessionId]));
    return activity ? { ...row, activity } : row;
  }

  output(
    scope: Pick<SessionOutputPage, "hostId" | "projectId" | "sessionId">,
    items: SessionOutputPage["items"],
  ) {
    const id = JSON.stringify([scope.hostId, scope.projectId, scope.sessionId]);
    const steps = items.flatMap((item) => this.steps.get(JSON.stringify([id, item.itemId])) ?? []);
    const live = this.live.get(id);
    const media = items.flatMap((item) => this.media.get(JSON.stringify([id, item.itemId])) ?? []);
    return {
      ...(media.length && { media }),
      ...(steps.length && { steps }),
      ...(live !== undefined && { live }),
    };
  }
}
