import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { check, code } from "./protocol.js";

const probe = "session-v2/sessions/inputCapabilities";
const prepare = "session-v2/sessions/prepareDraft";
type Capabilities = SessionV3Result<typeof probe>;
type Request = <M extends typeof probe | typeof prepare>(
  method: M,
  params: SessionV3Params<M>,
) => Promise<SessionV3Result<M>>;

/** One instance per physical connection. Protocol support says nothing
 * about a particular engine's capabilities or model inventory. */
export class SessionInputFeatures {
  private pending?: Promise<Capabilities>;
  constructor(
    private readonly hostId: string,
    private readonly request: Request,
  ) {}

  capabilities(): Promise<Capabilities> {
    return (this.pending ??= this.probe().catch((error) => {
      this.pending = undefined;
      throw error;
    }));
  }

  private async probe() {
    const { hostId } = this;
    try {
      const reply = await this.request(probe, { hostId });
      check(reply.hostId === hostId, "Session Host changed");
      return reply;
    } catch (error) {
      if (code(error) !== -32601) throw error;
      return { hostId, drafts: false, goals: false, quickChat: false };
    }
  }

  async draft(projectId: string, sessionId: string) {
    check((await this.capabilities()).drafts, "Host upgrade required for Session drafts");
    const address = { hostId: this.hostId, projectId, sessionId };
    const result = await this.request(prepare, address);
    check(
      result.hostId === this.hostId &&
        result.projectId === projectId &&
        result.sessionId === sessionId,
      "Session draft scope changed",
    );
    return result;
  }
}
