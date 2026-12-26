/** Updates one plugin the way a host does. Arguments: the plugin, and its marketplace if it has one. */
import { updatePluginByName } from "../src/plugins/installer/update.js";
import { installPlugin } from "../src/plugins/pluginInstaller.js";

const [plugin = "", marketplace] = process.argv.slice(2);
if (marketplace) {
  const result = await installPlugin(plugin, marketplace);
  if (!result.ok) throw new Error(result.error);
} else {
  await updatePluginByName(plugin, new Date().toISOString(), true);
}
