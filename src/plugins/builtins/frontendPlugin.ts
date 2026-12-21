import { FrontendLanguageAdapter } from "../../languages/adapters/frontendAdapter.js";
import { APP_VERSION } from "../../runtime/appVersion.js";
import type { AppPlugin } from "../types.js";

export const frontendBuiltinPlugin: AppPlugin = {
  id: "builtin-frontend",
  name: "Frontend / Node.js 适配器",
  version: APP_VERSION,
  description: "提供 package.json / Monorepo / Vite / Next.js / Webpack 前端应用发现、包管理器与 .npmrc 适配及错误解析。",
  category: "language",
  builtin: true,
  defaultEnabled: true,
  setup(ctx) {
    ctx.registerLanguageAdapter(new FrontendLanguageAdapter());
  },
};
