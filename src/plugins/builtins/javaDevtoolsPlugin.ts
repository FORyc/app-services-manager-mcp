import { APP_VERSION } from "../../runtime/appVersion.js";
import type { AppPlugin } from "../types.js";

export const javaDevtoolsBuiltinPlugin: AppPlugin = {
  id: "builtin-java-devtools",
  name: "Java Debug / 快速编译 / HotSwap",
  version: APP_VERSION,
  description: "按需附着 Arthas MCP 调试代理、Maven/Gradle 混合快速增量编译与 JDWP/Arthas 双路径标准热发布（零常驻内存）。",
  category: "devtools",
  builtin: true,
  defaultEnabled: true,
  configSchema: [
    {
      key: "arthasIdleTimeoutMinutes",
      label: "Arthas 空闲自动断开（分钟）",
      type: "number",
      defaultValue: 10,
      description: "无调试请求超过该时长后自动卸载 Arthas 释放 JVM 内存",
    },
    {
      key: "maxFastJavacFiles",
      label: "javac-fast 最大文件数阈值",
      type: "number",
      defaultValue: 5,
      description: "单次增量编译超过该文件数时自动回退至 mvnd / mvn",
    },
  ],
  setup(ctx) {
    ctx.registerDebugProvider({
      id: "java-arthas-jdwp",
      name: "Arthas MCP + JDWP HotSwap",
      languageId: "java",
      capabilities: ["arthas-mcp", "jdwp-redefine", "arthas-retransform", "javac-fast"],
      description: "On-demand Arthas 4.x MCP Streamable HTTP diagnostics & dual-path HotSwap",
    });
  },
};
