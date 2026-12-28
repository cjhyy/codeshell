import {
  catalogEntryOrigins,
  getMergedCatalog,
  summarizeProjectTrust,
} from "@cjhyy/code-shell-core/internal";
import { modelMetadata, modelReasoning, providerModels } from "../model-provider-views.js";
import { getProjectStore } from "../project-store.js";
import {
  requireRendererProjectPath,
  requireRendererProjectPrimary,
} from "../renderer-project-path.js";
import { getTrust } from "@cjhyy/code-shell-host/project-trust";
import { loadRecents } from "../recents-store.js";
import { readSettings } from "../settings-service.js";
import { catalogList, listScopes, workspaceAccess } from "../sources-service.js";
import { getPluginMedia } from "../plugin-media-service.js";
import { getPluginDetail } from "../plugins-service.js";
import { InvalidParams } from "./server.js";
import {
  businessRead,
  noBusinessArguments,
  businessArguments,
  textArgument,
} from "./business-read.js";

function projectPath(input: unknown) {
  return { path: textArgument(businessArguments(input, ["path"]).path) };
}

export const configurationReads = [
  businessRead("projects/list", noBusinessArguments, () => getProjectStore().list()),
  businessRead("projects/recents", noBusinessArguments, () => loadRecents()),
  businessRead("projects/trust", projectPath, async ({ path }) =>
    getTrust(await requireRendererProjectPath(path)),
  ),
  businessRead("projects/trustRisks", projectPath, async ({ path }) =>
    summarizeProjectTrust(await requireRendererProjectPath(path)),
  ),
  businessRead(
    "settings/user",
    (input) => {
      if (businessArguments(input, ["scope"]).scope !== "user")
        throw new InvalidParams("Expected user settings scope");
      return { scope: "user" as const };
    },
    () => readSettings("user"),
  ),
  businessRead("sources/catalog", noBusinessArguments, catalogList),
  businessRead(
    "sources/projectAccess",
    (input) => ({ projectId: textArgument(businessArguments(input, ["projectId"]).projectId) }),
    async ({ projectId }) => workspaceAccess((await requireRendererProjectPrimary(projectId)).path),
  ),
  businessRead(
    "sources/scopes",
    (input) => ({ sourceId: textArgument(businessArguments(input, ["sourceId"]).sourceId) }),
    ({ sourceId }) => listScopes(sourceId),
  ),
  businessRead(
    "plugins/detail",
    (input) => ({ installKey: textArgument(businessArguments(input, ["installKey"]).installKey) }),
    ({ installKey }) => getPluginDetail(installKey),
  ),
  businessRead(
    "plugins/media",
    (input) => {
      const { installKey, includeScreenshots } = businessArguments(input, [
        "installKey",
        "includeScreenshots",
      ]);
      if (includeScreenshots !== undefined && typeof includeScreenshots !== "boolean")
        throw new InvalidParams();
      return { installKey: textArgument(installKey), includeScreenshots };
    },
    ({ installKey, includeScreenshots }) => getPluginMedia(installKey, includeScreenshots === true),
  ),
  businessRead(
    "models/meta",
    (input) => {
      const { models, providers } = businessArguments(input, ["models", "providers"]);
      return { models, providers };
    },
    ({ models, providers }) => modelMetadata(models, providers),
  ),
  businessRead(
    "models/reasoning",
    (input) => {
      const { kind, model } = businessArguments(input, ["kind", "model"]);
      if (typeof kind !== "string" || typeof model !== "string") throw new InvalidParams();
      return { kind, model };
    },
    ({ kind, model }) => modelReasoning(kind, model),
  ),
  businessRead(
    "models/provider",
    (input) => {
      const { provider, refresh } = businessArguments(input, ["provider", "refresh"]);
      if (refresh !== undefined && typeof refresh !== "boolean") throw new InvalidParams();
      return { provider, refresh };
    },
    ({ provider, refresh }, context) => providerModels(provider, refresh, context.assertCurrent),
  ),
  businessRead("models/catalog", noBusinessArguments, getMergedCatalog),
  businessRead("models/catalogOrigins", noBusinessArguments, catalogEntryOrigins),
];
