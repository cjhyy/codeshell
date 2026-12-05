import React from "react";

export function loadPage<Props extends object>(load: () => Promise<React.ComponentType<Props>>) {
  const Page = React.lazy(async () => {
    try {
      return { default: await load() };
    } catch {
      // A tab may outlive its deployment and request a file from the previous build.
      return {
        default: () => (
          <section className="auth-card" role="alert">
            <p>页面暂时无法载入。</p>
            <button className="website-button" onClick={() => window.location.reload()}>
              重新加载
            </button>
          </section>
        ),
      };
    }
  });
  return function DeferredPage(props: Props) {
    return (
      <React.Suspense fallback={<p role="status">正在载入页面…</p>}>
        <Page {...props} />
      </React.Suspense>
    );
  };
}
