import http from "node:http";

const port = Number.parseInt(process.env.MOCK_PORT || "18080", 10);
const appName = process.env.MOCK_APP_NAME || "DemoApplication";
const failOnStart = process.env.FAIL_ON_START === "1";

console.log(`2026-12-18 19:00:00.001  INFO 12345 --- [main] com.example.${appName} : Starting ${appName} using Java 21`);
console.log(`2026-12-18 19:00:00.050  WARN 12345 --- [main] com.example.Config : Sample startup warning for profile=${process.env.SPRING_PROFILES_ACTIVE || "default"}`);

if (failOnStart) {
  console.error("2026-12-18 19:00:00.100 ERROR 12345 --- [main] o.s.boot.SpringApplication : Application run failed");
  console.error("java.lang.IllegalStateException: Simulated bean creation failure");
  process.exit(1);
}

const server = http.createServer((req, res) => {
  if (req.url === "/actuator/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        status: "UP",
        components: {
          diskSpace: { status: "UP" },
          ping: { status: "UP" },
        },
      })
    );
    return;
  }

  if (req.url === "/log-error") {
    console.error("2026-12-18 19:00:05.000 ERROR 12345 --- [http-nio] com.example.OrderController : Simulated runtime database timeout");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("logged");
    return;
  }

  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
});

server.on("error", (err) => {
  console.error(`mock-spring-app listen error on port ${port}: ${err && err.message ? err.message : err}`);
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`2026-12-18 19:00:00.420  INFO 12345 --- [main] o.s.b.w.embedded.tomcat.TomcatWebServer : Tomcat started on port ${port} (http)`);
  console.log(`2026-12-18 19:00:00.430  INFO 12345 --- [main] com.example.${appName} : Started ${appName} in 0.43 seconds (process running for 0.65)`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
