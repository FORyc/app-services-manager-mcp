import { PythonLanguageAdapter } from "../../languages/adapters/pythonAdapter.js";
import { APP_VERSION } from "../../runtime/appVersion.js";
import type { AppPlugin } from "../types.js";

export const pythonBuiltinPlugin: AppPlugin = {
  id: "builtin-python",
  name: "Python 适配器",
  version: APP_VERSION,
  description:
    "识别 pyproject.toml / requirements.txt / manage.py 与 FastAPI / Flask / Django，按 uv.lock+uv > .venv/venv > poetry > python3/python 选择运行时。",
  category: "language",
  builtin: true,
  defaultEnabled: true,
  setup(ctx) {
    ctx.registerLanguageAdapter(new PythonLanguageAdapter());
  },
};
