// Metro resolves the shared remote-client logic straight from
// packages/web/src (no build step, no copy). That package is authored for
// Node-style ESM, so relative imports carry a `.js` suffix that points at a
// `.ts`/`.tsx` source file; Metro needs to be told to try the source.
//
// The private Session client is loaded the same way, from its own source in
// packages/session-client/src, so the phone runs the one shared implementation.
//
// Every bare import — including `react` from packages/web — must resolve from
// this app's node_modules: the repo's Bun workspace carries its own React
// version, and two Reacts in one bundle break hooks.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const repoRoot = path.resolve(projectRoot, "../..");
const webSrc = path.join(repoRoot, "packages/web/src");
const webApp = path.join(repoRoot, "packages/web/app");
const sessionClient = path.join(repoRoot, "packages/session-client/src");
const coreSrc = path.join(repoRoot, "packages/core/src");
const sessionProtocol = path.join(coreSrc, "protocol/session-v2.ts");
const coreZod = require.resolve("zod", { paths: [path.join(repoRoot, "packages/core")] });
const WEB_ALIAS = "@codeshell/web/";

const config = getDefaultConfig(projectRoot);
// The generated Expo DOM entry embeds the path to this checkout's TerminalSurface.
// A shared Metro cache must not point a second worktree at the first one's source.
config.cacheVersion = (config.cacheVersion ?? "") + ":" + projectRoot;

config.watchFolders = [
  webSrc,
  webApp,
  sessionClient,
  // The protocol imports its item-fold limits and types from sibling Core
  // directories, all pure TypeScript with Zod as the only package.
  coreSrc,
  // The protocol uses the workspace's locked Zod version.
  path.resolve(coreZod, "../.."),
];
// Bare imports made from packages/web resolve as if made from this app.
const appOrigin = path.join(projectRoot, "App.tsx");

const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = upstream ?? context.resolveRequest;
  let name = moduleName;
  if (name === "@cjhyy/code-shell-session-client")
    return resolve(context, path.join(sessionClient, "index.ts"), platform);
  if (name === "@cjhyy/code-shell-core/session-v2")
    return resolve(context, sessionProtocol, platform);
  const fromCore = context.originModulePath.startsWith(coreSrc + path.sep);
  if (fromCore && name === "zod") return resolve(context, coreZod, platform);
  if (name.startsWith(WEB_ALIAS)) name = path.join(webSrc, name.slice(WEB_ALIAS.length));
  if (name.startsWith("@codeshell/account-ui/"))
    name = path.join(webApp, name.slice("@codeshell/account-ui/".length));
  const fromWeb = [webSrc, webApp, sessionClient].some((root) =>
    context.originModulePath.startsWith(root + path.sep),
  );
  if (fromWeb && !name.startsWith(".") && !path.isAbsolute(name)) {
    return resolve({ ...context, originModulePath: appOrigin }, name, platform);
  }
  if (
    ((fromWeb || fromCore) && name.startsWith(".")) ||
    name.startsWith(webSrc) ||
    name.startsWith(webApp)
  ) {
    if (name.endsWith(".js")) {
      try {
        return resolve(context, name.slice(0, -3), platform);
      } catch {
        /* fall through to the literal path */
      }
    }
  }
  return resolve(context, name, platform);
};

module.exports = config;
