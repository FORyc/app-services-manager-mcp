import fs from "node:fs";
import path from "node:path";

const srcDir = path.resolve("src", "ui", "public");
const destDir = path.resolve("dist", "ui", "public");

if (fs.existsSync(srcDir)) {
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true, force: true });
}
