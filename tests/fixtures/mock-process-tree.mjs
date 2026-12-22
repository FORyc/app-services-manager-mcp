import { spawn } from "node:child_process";
import http from "node:http";

const port = Number.parseInt(process.env.MOCK_PORT || "18081", 10);
const childCode = `
const http = require("http");
const port = ${port};
const server = http.createServer((req, res) => {
  if (req.url === "/actuator/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "UP" }));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("child-ok");
});
server.listen(port, "127.0.0.1", () => {
  console.log("child listening on http://127.0.0.1:" + port);
});
setInterval(() => {}, 20000);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`;

const child = spawn(process.execPath, ["-e", childCode], {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let announced = false;
const announceReady = () => {
  if (announced) return;
  announced = true;
  console.log("parent pid=" + process.pid + " child pid=" + child.pid);
  console.log("2026-12-22 10:00:00.000  INFO --- [main] com.example.TreeApp : Started TreeApp in 0.12 seconds");
};

if (child.stdout) {
  child.stdout.on("data", (buf) => {
    const text = buf.toString("utf8");
    process.stdout.write(text);
    if (/listening on/i.test(text)) announceReady();
  });
}
if (child.stderr) child.stderr.on("data", (buf) => process.stderr.write(buf));

child.on("error", (err) => {
  console.error("child spawn error", err);
});

const shutdown = () => {
  try {
    if (child.pid) child.kill("SIGTERM");
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(0), 300).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
setInterval(() => {}, 20000);
