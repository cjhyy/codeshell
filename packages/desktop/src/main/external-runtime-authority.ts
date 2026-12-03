import type { PermissionMode, SessionProjectBinding } from "@cjhyy/code-shell-core";
import { canonicalKey } from "@cjhyy/code-shell-core/internal";

/** The data Main supplies for the requested project root. */
export interface ExternalRuntimeMainAuthority {
  projectBinding?: SessionProjectBinding;
  projectTrusted: boolean;
}

export interface ExternalRuntimeAuthority extends ExternalRuntimeMainAuthority {
  key: string;
  cwdKey: string;
  mainRoot: string;
  mainRootKey: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  hostToolsEnabled: boolean;
  epoch: number;
  mainRootEpoch: number;
}

export class ExternalRuntimeAuthorities {
  private readonly epochs = new Map<string, number>();

  constructor(
    private readonly readMainAuthority: (mainRoot: string) => ExternalRuntimeMainAuthority,
  ) {}

  capture(
    request: {
      cwd: string;
      mainRoot?: string;
      permissionMode?: PermissionMode;
      planMode?: boolean;
    },
    hostToolsEnabled: boolean,
  ): ExternalRuntimeAuthority {
    const cwdKey = canonicalKey(request.cwd);
    const mainRoot = request.mainRoot ?? request.cwd;
    const mainRootKey = canonicalKey(mainRoot);
    const { projectBinding, projectTrusted } = this.readMainAuthority(mainRoot);
    const values = {
      cwdKey,
      mainRoot,
      mainRootKey,
      projectBinding: projectBinding && {
        projectId: projectBinding.projectId,
        mainRootId: projectBinding.mainRootId,
      },
      projectTrusted,
      permissionMode: request.permissionMode ?? "default",
      planMode: request.planMode === true,
      hostToolsEnabled,
      epoch: this.epochs.get(cwdKey) ?? 0,
      mainRootEpoch: this.epochs.get(mainRootKey) ?? 0,
    };
    return { ...values, key: JSON.stringify(values) };
  }

  wasRevoked(snapshot: ExternalRuntimeAuthority): boolean {
    return (
      (this.epochs.get(snapshot.cwdKey) ?? 0) !== snapshot.epoch ||
      (this.epochs.get(snapshot.mainRootKey) ?? 0) !== snapshot.mainRootEpoch
    );
  }

  revoke(cwd: string): string {
    const key = canonicalKey(cwd);
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    return key;
  }
}
