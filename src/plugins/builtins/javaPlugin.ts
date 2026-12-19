import { JavaLanguageAdapter } from "../../languages/adapters/javaAdapter.js";
import type { AppPlugin } from "../types.js";

export const javaBuiltinPlugin: AppPlugin = {
  id: "builtin-java",
  name: "Java / Spring Boot 适配器",
  version: "0.2.0",
  description: "提供 Maven/Gradle 多模块与 IDEA Run Configurations 服务发现、环境预检、启停与 Java 异常堆栈聚合。",
  category: "language",
  builtin: true,
  defaultEnabled: true,
  setup(ctx) {
    ctx.registerLanguageAdapter(new JavaLanguageAdapter());
  },
};
