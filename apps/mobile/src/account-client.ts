import { phoneText } from "./phone-messages";
import { fetch as nativeFetch } from "expo/fetch";
import { Platform } from "react-native";
import { readAccountFeatures } from "@codeshell/web/account/features";
import { AccountWebClient } from "@codeshell/account-ui/account-api";
import { withAccountCookieLock } from "@codeshell/account-ui/account-cookie-lock";

export const ACCOUNT_ORIGIN = "https://codeshell.site";

// The native app has one JS runtime and a private OS cookie jar. Web builds
// share cookies across tabs and retain the website's cross-tab lock.
let previous: Promise<unknown> = Promise.resolve();
function nativeCookieLock<T>(operation: () => Promise<T>): Promise<T> {
  const next = previous.then(operation, operation);
  previous = next.catch(() => undefined);
  return next;
}

async function fetchService(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (Platform.OS !== "web") headers.set("Origin", ACCOUNT_ORIGIN);
  const response = await nativeFetch(url, {
    method: init?.method,
    body: init?.body,
    signal: init?.signal,
    credentials: init?.credentials,
    headers,
    redirect: "error",
  });
  return response as unknown as Response;
}

export const accountFetch: typeof fetch = async (path, init) => {
  if (typeof path !== "string" || !path.startsWith("/api/v1/account/"))
    throw new Error(phoneText("invalidAccountAddress"));
  const url = new URL(path, ACCOUNT_ORIGIN);
  if (url.origin !== ACCOUNT_ORIGIN || !url.pathname.startsWith("/api/v1/account/"))
    throw new Error(phoneText("invalidAccountAddress"));
  return fetchService(url.href, init);
};

export const mobileCookieLock = Platform.OS === "web" ? withAccountCookieLock : nativeCookieLock;

export const cloudFetch: typeof fetch = async (path, init) => {
  if (
    typeof path !== "string" ||
    ![
      "/api/v1/cloud-browser/capabilities",
      "/api/v1/cloud-browser/session",
      "/api/v1/cloud-browser/status",
      "/api/v1/cloud-browser/logout",
      "/api/v1/projects",
    ].includes(path)
  )
    throw new Error(phoneText("invalidCloudAddress"));
  return fetchService(ACCOUNT_ORIGIN + path, init);
};

/** Older versions signed in with a cookie; it must not stay listed after the first new sign-in. */
export async function retireCookieSession() {
  if (Platform.OS === "web") return;
  const cookie = new AccountWebClient(accountFetch, mobileCookieLock);
  try {
    const session = await cookie.restoreSession();
    if (!session.authenticated) return;
    cookie.setSession(session);
    await cookie.logoutSession();
  } catch {
    // It stays listed as an older sign-in, where it can be removed.
  }
}

export async function registrationPolicy(signal: AbortSignal) {
  const response = await accountFetch("/api/v1/account/status", { credentials: "omit", signal });
  if (!response.ok) throw new Error(phoneText("registrationReadFailed"));
  const data = await response.json();
  if (typeof data.registrationAllowed !== "boolean")
    throw new Error(phoneText("invalidRegistrationOptions"));
  const features = readAccountFeatures(data);
  return {
    cloudChat: features["cloud.chat"],
    cloudProjects: features["cloud.projects"],
    allowed: data.registrationAllowed === true,
    invitation: data.invitationRequired === true,
  };
}
