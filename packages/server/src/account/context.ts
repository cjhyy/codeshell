import {
  accountPublicOrigin,
  parseAccountContext,
  parsePreferenceModule,
  PREFERENCE_PATH,
  validContextRevision,
  type AccountContextSubject,
  type PreferencePatch,
  type PreferenceModule,
} from "@cjhyy/code-shell-web/account";
import type { CloudAccountTransport } from "./http.js";

export type NativeContextRequest =
  | { op: "read"; subject: AccountContextSubject }
  | {
      op: "patch";
      subject: AccountContextSubject;
      root: string;
      revision: string;
      mutationId: string;
      patch: PreferencePatch;
    };

export type NativeContextResult =
  | {
      op: "read";
      subject: AccountContextSubject;
      root: string;
      revision: string;
      preferences?: PreferenceModule;
    }
  | {
      op: "patch";
      subject: AccountContextSubject;
      root: string;
      conflict: boolean;
      module: PreferenceModule;
    };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
function invalid(): never {
  throw Error("账号偏好请求无效。");
}

/** Project the finite protocol at the process boundary. Raw URLs, headers and secrets never enter it. */
export function nativeContextInput(raw: unknown): NativeContextRequest {
  const input = object(raw),
    expected = object(input?.subject);
  if (
    !input ||
    !expected ||
    typeof expected.accountOrigin !== "string" ||
    !accountPublicOrigin(expected.accountOrigin) ||
    typeof expected.accountId !== "string" ||
    !uuid.test(expected.accountId)
  )
    return invalid();
  const subject = {
    accountOrigin: expected.accountOrigin,
    accountId: expected.accountId,
  };
  if (Object.keys(expected).some((k) => !Object.hasOwn(subject, k))) return invalid();
  if (input.op === "read" && Object.keys(input).length === 2) return { op: "read", subject };
  const patch = object(input.patch);
  if (
    input.op !== "patch" ||
    Object.keys(input).length !== 6 ||
    !patch ||
    typeof input.root !== "string" ||
    !uuid.test(input.root) ||
    !validContextRevision(input.revision) ||
    typeof input.mutationId !== "string" ||
    !uuid.test(input.mutationId)
  )
    return invalid();
  const keys = Object.keys(patch);
  if (!keys.length || keys.some((k) => k !== "uiLanguage" && k !== "themeMode")) return invalid();
  const clean: PreferencePatch = {};
  if (Object.hasOwn(patch, "themeMode")) {
    const theme = patch.themeMode;
    if (theme !== null && theme !== "light" && theme !== "dark" && theme !== "system")
      return invalid();
    clean.themeMode = theme;
  }
  if (Object.hasOwn(patch, "uiLanguage")) {
    const language = patch.uiLanguage;
    if (language !== null && language !== "zh" && language !== "en") return invalid();
    clean.uiLanguage = language;
  }
  return {
    op: "patch",
    subject,
    root: input.root,
    mutationId: input.mutationId,
    revision: input.revision,
    patch: clean,
  };
}

export async function readOrPatchNativeContext(
  request: CloudAccountTransport,
  input: NativeContextRequest,
  root: string,
  token: string,
  signal: AbortSignal,
): Promise<NativeContextResult> {
  const { subject } = input;
  const auth = { origin: subject.accountOrigin, token, signal };
  if (input.op === "read") {
    const raw = await request({ ...auth, method: "GET", path: "/api/v1/account/context" });
    return { op: "read", subject, root, ...parseAccountContext(raw, subject) };
  }
  const raw = object(
    await request({
      ...auth,
      method: "PATCH",
      path: "/api/v1/account" + PREFERENCE_PATH,
      preferenceRevision: input.revision,
      body: {
        expectedAccountId: subject.accountId,
        expectedRootSessionId: root,
        mutationId: input.mutationId,
        patch: input.patch,
      },
    }),
  );
  const module = parsePreferenceModule(raw?.module);
  if (!module || module.status === "unavailable") throw Error("账号服务返回了无效的偏好。");
  return {
    op: "patch",
    subject,
    root,
    conflict: raw?.error === "context_revision_mismatch",
    module,
  };
}
