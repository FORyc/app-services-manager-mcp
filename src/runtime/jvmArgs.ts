import { tokenizeArgs } from "../discovery/ideaConfig.js";

/**
 * Split JVM parameters by line and then by whitespace, preserving single/double quoted segments.
 * Windows paths inside quotes stay intact; unquoted backslashes are not treated as escapes
 * unless they precede a quote (see tokenizeArgs).
 */
export function parseJvmArgs(input: string | string[] | undefined | null): string[] {
  if (input == null) return [];
  const lines = Array.isArray(input) ? input : String(input).split(/\r?\n/);
  const tokens: string[] = [];
  for (const line of lines) {
    for (const tok of tokenizeArgs(line)) {
      if (tok) tokens.push(tok);
    }
  }
  return tokens;
}
