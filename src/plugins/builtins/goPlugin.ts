import { GoLanguageAdapter } from "../../languages/adapters/goAdapter.js";
import { APP_VERSION } from "../../runtime/appVersion.js";
import type { AppPlugin } from "../types.js";

export const goBuiltinPlugin: AppPlugin = {
  id: "builtin-go",
  name: "Go 适配器",
  version: APP_VERSION,
  description: "识别 go.mod、cmd/* 各服务与根目录 main.go，使用 go run 启动，停止时清理整棵进程树。",
  category: "language",
  builtin: true,
  defaultEnabled: true,
  setup(ctx) {
    ctx.registerLanguageAdapter(new GoLanguageAdapter());
  },
};
