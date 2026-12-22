import { describe, it, expect } from "vitest";
import { parseJvmArgs } from "../src/runtime/jvmArgs.js";
import { tokenizeArgs } from "../src/discovery/ideaConfig.js";

describe("JVM argument splitting (whitespace + quotes + lines)", () => {
  it("splits on whitespace and keeps double-quoted values", () => {
    expect(parseJvmArgs('-Xmx512m -Dfoo="bar baz" -XX:+UseG1GC')).toEqual([
      "-Xmx512m",
      "-Dfoo=bar baz",
      "-XX:+UseG1GC",
    ]);
  });

  it("keeps single-quoted values and supports mixed quotes", () => {
    expect(parseJvmArgs("-Dname='Alice Bob' -Dtitle=\"x y\"")).toEqual([
      "-Dname=Alice Bob",
      "-Dtitle=x y",
    ]);
  });

  it("splits by line then by whitespace", () => {
    expect(parseJvmArgs("-Xmx1g\n-Dfoo=bar -Dpath=\"a b\"\n")).toEqual([
      "-Xmx1g",
      "-Dfoo=bar",
      "-Dpath=a b",
    ]);
  });

  it("does not re-split an already-tokenized array", () => {
    expect(parseJvmArgs(["-Xmx256m", "-Dpath=C:\\Program Files\\app", "-Ddesc=Order Dev"])).toEqual([
      "-Xmx256m",
      "-Dpath=C:\\Program Files\\app",
      "-Ddesc=Order Dev",
    ]);
  });

  it("preserves Windows paths inside quotes", () => {
    const winPath = "D:\\work\\my app";
    const input = `-Ddir="${winPath}" -Xms128m`;
    expect(parseJvmArgs(input)).toEqual([`-Ddir=${winPath}`, "-Xms128m"]);
  });

  it("returns empty for blank input", () => {
    expect(parseJvmArgs(undefined)).toEqual([]);
    expect(parseJvmArgs("")).toEqual([]);
    expect(parseJvmArgs("   \n  ")).toEqual([]);
  });

  it("reuses tokenizeArgs for a single line", () => {
    expect(tokenizeArgs('-Dfoo="bar baz"')).toEqual(["-Dfoo=bar baz"]);
  });
});
