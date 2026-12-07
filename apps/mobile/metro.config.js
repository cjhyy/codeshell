// Metro resolves the shared remote-client logic straight from
// packages/web/src (no build step, no copy). That package is authored for
// Node-style ESM, so relative imports carry a `.js` suffix that points at a
// `.ts`/`.tsx` source file; Metro needs to be told to try the source.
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
const WEB_ALIAS = "@codeshell/web/";

const config = getDefaultConfig(projectRoot);

config.watchFolders = [webSrc, webApp];
// Bare imports made from packages/web resolve as if made from this app.
const appOrigin = path.join(projectRoot, "App.tsx");

const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = upstream ?? context.resolveRequest;
  let name = moduleName;
  if (name.startsWith(WEB_ALIAS)) name = path.join(webSrc, name.slice(WEB_ALIAS.length));
  if (name.startsWith("@codeshell/account-ui/"))
    name = path.join(webApp, name.slice("@codeshell/account-ui/".length));
  const fromWeb = [webSrc, webApp].some((root) =>
    context.originModulePath.startsWith(root + path.sep),
  );
  if (fromWeb && !name.startsWith(".") && !path.isAbsolute(name)) {
    return resolve({ ...context, originModulePath: appOrigin }, name, platform);
  }
  if ((fromWeb && name.startsWith(".")) || name.startsWith(webSrc) || name.startsWith(webApp)) {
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
