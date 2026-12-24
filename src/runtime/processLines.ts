import { isUtf8 } from "node:buffer";
import { createInterface } from "node:readline";
import { Transform, type Readable } from "node:stream";

const gbk = new TextDecoder("gbk");

// 每行只向解码器传递有限前缀，避免未换行的构建输出无限累积。
export function limitProcessLines(input: Readable, maxBytes: number) {
  let remaining = maxBytes;
  return input.pipe(new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 10 && chunk[i] !== 13) continue;
        this.push(chunk.subarray(start, Math.min(i, start + remaining)));
        this.push(chunk.subarray(i, i + 1));
        start = i + 1;
        remaining = maxBytes;
      }
      const end = Math.min(chunk.length, start + remaining);
      if (end > start) this.push(chunk.subarray(start, end));
      remaining -= end - start;
      done();
    },
  }));
}

export function readProcessLines(input: Readable, onLine: (line: string) => void, windows = process.platform === "win32") {
  // Latin-1 一对一保留字节，先按 CR/LF 分行，再判断完整行的编码。
  const lines = createInterface({ input: input.setEncoding("latin1"), crlfDelay: Infinity });
  lines.on("line", raw => {
    const bytes = Buffer.from(raw, "latin1");
    onLine(windows && !isUtf8(bytes) ? gbk.decode(bytes) : bytes.toString("utf8"));
  });
}
