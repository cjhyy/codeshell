import React from "react";
import { useWebsiteLanguage } from "./website-language.js";

// Kept local so the entry chunk does not pull in the workbench message catalogs.
const text = {
  failed: ["页面暂时无法载入。", "This page could not be loaded."],
  retry: ["重试", "Retry"],
  reload: ["重新加载", "Reload"],
  loading: ["正在载入页面…", "Loading page…"],
} as const;

function useText() {
  const language = useWebsiteLanguage() === "en" ? 1 : 0;
  return (key: keyof typeof text) => text[key][language];
}

function LoadFailure({ retry }: { retry: () => void }) {
  const t = useText();
  return (
    <section className="auth-card" role="alert">
      <p>{t("failed")}</p>
      <button className="website-button" onClick={retry}>
        {t("retry")}
      </button>
      {/* A tab may outlive its deployment and request a file from the previous build. */}
      <button className="website-button" onClick={() => window.location.reload()}>
        {t("reload")}
      </button>
    </section>
  );
}

function LoadingPage() {
  const t = useText();
  return <p role="status">{t("loading")}</p>;
}

type Retry = { retry: () => void };

export function loadPage<Props extends object>(load: () => Promise<React.ComponentType<Props>>) {
  // React.lazy caches its first result forever, including a failure fallback. Only a successful
  // import is kept: after a failure the next lazy is armed, so a retry or later visit imports again.
  let current: React.LazyExoticComponent<React.ComponentType<Props & Retry>>;
  const arm = () => {
    current = React.lazy(async () => {
      try {
        const Component = await load();
        return {
          default: ({ retry: _retry, ...props }: Props & Retry) => (
            <Component {...(props as Props)} />
          ),
        };
      } catch {
        arm();
        return { default: ({ retry }: Props & Retry) => <LoadFailure retry={retry} /> };
      }
    });
  };
  arm();
  return function DeferredPage(props: Props) {
    const [, retry] = React.useReducer((count: number) => count + 1, 0);
    const Page = current;
    return (
      <React.Suspense fallback={<LoadingPage />}>
        <Page {...props} retry={retry} />
      </React.Suspense>
    );
  };
}
