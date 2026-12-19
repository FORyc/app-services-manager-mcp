import { PluginManager, type PluginManagerOptions } from "../pluginManager.js";
import { javaBuiltinPlugin } from "./javaPlugin.js";
import { frontendBuiltinPlugin } from "./frontendPlugin.js";
import { javaDevtoolsBuiltinPlugin } from "./javaDevtoolsPlugin.js";

export { javaBuiltinPlugin } from "./javaPlugin.js";
export { frontendBuiltinPlugin } from "./frontendPlugin.js";
export { javaDevtoolsBuiltinPlugin } from "./javaDevtoolsPlugin.js";

export async function createDefaultPluginManager(
  options: PluginManagerOptions & { loadExternal?: boolean }
): Promise<PluginManager> {
  const pm = new PluginManager(options);
  await pm.loadState();
  await pm.register(javaBuiltinPlugin, { source: "builtin" });
  await pm.register(frontendBuiltinPlugin, { source: "builtin" });
  await pm.register(javaDevtoolsBuiltinPlugin, { source: "builtin" });
  if (options.loadExternal !== false) {
    await pm.loadExternalPlugins();
  }
  return pm;
}
