import { isUtf8 } from "node:buffer";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

const gbk = new TextDecoder("gbk");

export function readProcessLines(input: Readable, onLine: (line: string) => void, windows = process.platform === "win32") {
  // Latin-1 一对一保留字节，先按 CR/LF 分行，再判断完整行的编码。
  const lines = createInterface({ input: input.setEncoding("latin1"), crlfDelay: Infinity });
  lines.on("line", raw => {
    const bytes = Buffer.from(raw, "latin1");
    onLine(windows && !isUtf8(bytes) ? gbk.decode(bytes) : bytes.toString("utf8"));
  });
}
