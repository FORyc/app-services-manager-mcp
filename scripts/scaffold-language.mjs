#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function toPascalCase(id) {
  return id
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase())
    .join("");
}

function toCamelCase(id) {
  const pascal = toPascalCase(id);
  return pascal ? pascal.charAt(0).toLowerCase() + pascal.slice(1) : id;
}

function parseArgs(argv) {
  let id = "";
  let displayName = "";
  let outDir = "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--name" && argv[i + 1]) {
      displayName = argv[++i];
    } else if (arg === "--out-dir" && argv[i + 1]) {
      outDir = argv[++i];
    } else if (!arg.startsWith("-") && !id) {
      id = arg;
    }
  }
  return { id: id.trim().toLowerCase(), displayName: displayName.trim(), outDir: outDir.trim() };
}

async function main() {
  const { id, displayName, outDir } = parseArgs(process.argv.slice(2));
  if (!id || !/^[a-z][a-z0-9-]*$/.test(id)) {
    console.error('Usage: npm run scaffold:language -- <id> [--name "Display Name"] [--out-dir <dir>]');
    console.error('Example: npm run scaffold:language -- python --name "Python"');
    process.exit(1);
  }

  const pascalName = toPascalCase(id);
  const camelName = toCamelCase(id);
  const finalDisplayName = displayName || pascalName;

  const tplDir = path.join(repoRoot, "templates", "language-adapter");
  const [adapterTpl, testTpl] = await Promise.all([
    fs.readFile(path.join(tplDir, "adapter.template.ts"), "utf8"),
    fs.readFile(path.join(tplDir, "adapter.test.template.ts"), "utf8"),
  ]);

  const render = (src) =>
    src
      .replace(/__ID__/g, id)
      .replace(/__PASCAL_NAME__/g, pascalName)
      .replace(/__CAMEL_NAME__/g, camelName)
      .replace(/__DISPLAY_NAME__/g, finalDisplayName);

  const adapterDest = outDir
    ? path.join(path.resolve(outDir), `${id}Adapter.ts`)
    : path.join(repoRoot, "src", "languages", "adapters", `${id}Adapter.ts`);
  const testDest = outDir
    ? path.join(path.resolve(outDir), `${id}Adapter.test.ts`)
    : path.join(repoRoot, "tests", `${id}Adapter.test.ts`);

  await fs.mkdir(path.dirname(adapterDest), { recursive: true });
  await fs.mkdir(path.dirname(testDest), { recursive: true });

  await Promise.all([
    fs.writeFile(adapterDest, render(adapterTpl), "utf8"),
    fs.writeFile(testDest, render(testTpl), "utf8"),
  ]);

  console.log(`Generated adapter: ${adapterDest}`);
  console.log(`Generated test:    ${testDest}`);
  console.log("");
  console.log("Next step — register in src/languages/registry.ts:");
  console.log(`  import { ${pascalName}LanguageAdapter } from "./adapters/${id}Adapter.js";`);
  console.log(`  // inside createDefaultLanguageRegistry(): .register(new ${pascalName}LanguageAdapter())`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
