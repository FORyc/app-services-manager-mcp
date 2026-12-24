import { tokenizeArgs } from "../discovery/ideaConfig.js";

/**
 * Split JVM parameters by line and then by whitespace, preserving single/double quoted segments.
 * Windows paths inside quotes stay intact; unquoted backslashes are not treated as escapes
 * unless they precede a quote (see tokenizeArgs).
 */
export function parseJvmArgs(input: string | string[] | undefined | null): string[] {
  if (input == null) return [];
  // Already-tokenized arrays must not be split again (Windows paths / quoted values).
  if (Array.isArray(input)) {
    return input.map((s) => String(s).trim()).filter((s) => s.length > 0);
  }
  const lines = String(input).split(/\r?\n/);
  const tokens: string[] = [];
  for (const line of lines) {
    for (const tok of tokenizeArgs(line)) {
      if (tok) tokens.push(tok);
    }
  }
  return tokens;
}

/** Spring Boot 会再次拆分 Maven 属性中的参数。 */
export function springBootArguments(args: string[]): string {
  return args.map(arg => {
    if (!/[\s"']/.test(arg) && arg.length) return arg;
    if (!arg.includes('"')) return '"' + arg + '"';
    if (!arg.includes("'")) return "'" + arg + "'";
    throw new Error("Spring Boot 参数同时含有单双引号，无法无损传递");
  }).join(" ");
}
