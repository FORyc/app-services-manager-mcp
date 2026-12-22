import { PluginManager, type PluginManagerOptions } from "../pluginManager.js";
import { javaBuiltinPlugin } from "./javaPlugin.js";
import { frontendBuiltinPlugin } from "./frontendPlugin.js";
import { javaDevtoolsBuiltinPlugin } from "./javaDevtoolsPlugin.js";
import { pythonBuiltinPlugin } from "./pythonPlugin.js";
import { goBuiltinPlugin } from "./goPlugin.js";

export { javaBuiltinPlugin } from "./javaPlugin.js";
export { frontendBuiltinPlugin } from "./frontendPlugin.js";
export { javaDevtoolsBuiltinPlugin } from "./javaDevtoolsPlugin.js";
export { pythonBuiltinPlugin } from "./pythonPlugin.js";
export { goBuiltinPlugin } from "./goPlugin.js";

export async function createDefaultPluginManager(
  options: PluginManagerOptions & { loadExternal?: boolean }
): Promise<PluginManager> {
  const pm = new PluginManager(options);
  await pm.loadState();
  await pm.register(javaBuiltinPlugin, { source: "builtin" });
  await pm.register(frontendBuiltinPlugin, { source: "builtin" });
  await pm.register(javaDevtoolsBuiltinPlugin, { source: "builtin" });
  await pm.register(pythonBuiltinPlugin, { source: "builtin" });
  await pm.register(goBuiltinPlugin, { source: "builtin" });
  if (options.loadExternal !== false) {
    await pm.loadExternalPlugins();
  }
  return pm;
}
