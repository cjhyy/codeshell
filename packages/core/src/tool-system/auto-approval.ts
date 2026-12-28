import type { ApprovalRequest, ApprovalResult } from "../types.js";
import type { ApprovalBackend, ApprovalRequestOptions } from "./permission.js";
import { classifyBashCommand } from "./bash-safety.js";

/**
 * Auto approval backend — uses fast-path heuristics to auto-approve safe operations.
 * Falls back to a delegate backend for uncertain cases.
 */
export class AutoApprovalBackend implements ApprovalBackend {
  constructor(private readonly delegate?: ApprovalBackend) {}

  async requestApproval(
    req: ApprovalRequest,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> {
    if (options?.requireExplicitApproval)
      return (
        this.delegate?.requestApproval(req, options) ?? {
          approved: false,
          failure: "unavailable",
          reason: "Explicit approval required",
        }
      );
    if (options?.askedByRule)
      return (
        this.delegate?.requestApproval(req, options) ?? {
          approved: false,
          failure: "unavailable",
          reason: "auto mode: a rule asks about this operation (no interactive approval available)",
        }
      );
    // Fast-path: auto-approve low-risk operations
    if (req.riskLevel === "low") {
      return { approved: true };
    }

    // Deny gate runs BEFORE the safe-prefix fast-path: a high-risk command
    // must never be auto-approved just because it begins with a "safe" verb
    // (e.g. `mkdir /tmp && rm -rf /`). The classifier already flagged it
    // dangerous; honor that first.
    if (req.riskLevel === "high") {
      if (this.delegate) {
        return this.delegate.requestApproval(req, options);
      }
      return {
        approved: false,
        failure: "unavailable",
        reason: "auto mode: high-risk operation denied (no interactive approval available)",
      };
    }

    // Auto-approve common safe patterns (only reachable for low/medium risk).
    if (this.isSafeOperation(req)) {
      return { approved: true };
    }

    // Medium risk that is NOT an established-safe operation: delegate if
    // available, otherwise fail CLOSED (matching the high-risk branch and the
    // "auto = approve safe operations only" contract). Auto-approving here
    // would silently run unvetted commands like `kill`, `npm publish`, or
    // unknown binaries.
    if (this.delegate) {
      return this.delegate.requestApproval(req, options);
    }
    return {
      approved: false,
      failure: "unavailable",
      reason: "auto mode: medium-risk operation denied (no interactive approval available)",
    };
  }

  private isSafeOperation(req: ApprovalRequest): boolean {
    const { toolName, args } = req;

    // Write/Edit to known safe paths
    if (toolName === "Write" || toolName === "Edit") {
      const filePath = String(args.file_path ?? "");
      // Allow writes to source code, tests, config, docs
      if (
        /\.(ts|js|tsx|jsx|py|rs|go|java|c|cpp|h|css|html|json|yaml|yml|toml|md|txt|sh)$/.test(
          filePath,
        )
      ) {
        return true;
      }
    }

    // Safe bash commands. Reuse the metacharacter-aware classifier instead of
    // a naive startsWith() prefix match — the latter only inspects the first
    // token and is blind to command chaining (`&&`/`||`/`;`), substitution,
    // redirection, and pipe-to-shell, so `mkdir /tmp && rm -rf /` would slip
    // through. classifyBashCommand handles all of those.
    if (toolName === "Bash") {
      const cmd = String(args.command ?? "");
      const level = classifyBashCommand(cmd);
      return level === "safe-read";
    }

    return false;
  }
}
