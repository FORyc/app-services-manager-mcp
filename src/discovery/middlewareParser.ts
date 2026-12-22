import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type { DiscoveredService, LocalMiddlewareRef, LocalMiddlewareType } from "../types.js";
import { parsePort, parsePropertiesContent, resolvePlaceholder } from "./configParser.js";
import {
  isComposeConfigFile,
  isDotEnvConfigFile,
  isSpringApplicationConfigFile,
} from "./middlewareFiles.js";
import { SCAN_MAX_DEPTH, SCAN_MAX_FILES, SCAN_SKIP_DIRS } from "./scanLimits.js";

const DEFAULT_PORTS: Record<Exclude<LocalMiddlewareType, "docker-compose">, number> = {
  mysql: 3306,
  redis: 6379,
  nacos: 8848,
  postgresql: 5432,
  rabbitmq: 5672,
  kafka: 9092,
  mongodb: 27017,
};

const TYPE_LABEL: Record<LocalMiddlewareType, string> = {
  mysql: "MySQL",
  redis: "Redis",
  nacos: "Nacos",
  postgresql: "PostgreSQL",
  rabbitmq: "RabbitMQ",
  kafka: "Kafka",
  mongodb: "MongoDB",
  "docker-compose": "Compose",
};

const SECRET_KEY = /(password|passwd|pwd|secret|token|credential|access[_-]?key)/i;

export function middlewareDisplayName(type: LocalMiddlewareType, name?: string): string {
  if (type === "docker-compose" && name && name.trim()) return name.trim();
  return TYPE_LABEL[type] ?? type;
}

export function isLocalHost(host: string | undefined | null): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h === "*" ||
    h === "host.docker.internal"
  );
}

function toPosixRel(from: string, to: string): string {
  const rel = path.relative(from, to);
  if (!rel || rel === "") return ".";
  return rel.split(path.sep).join("/");
}

function stripUserinfo(raw: string): string {
  return raw.replace(/^[^\s/]+@[^\s/]+$/, "");
}

/**
 * Parse host+port from a JDBC / redis / mongodb / amqp URL.
 * Discards userinfo and the rest of the connection string.
 */
export function parseEndpointFromUrl(raw: unknown): { host: string; port?: number; scheme?: string } | null {
  const resolved = resolvePlaceholder(raw);
  if (!resolved) return null;
  let s = resolved.trim();
  if (!s) return null;
  s = s.replace(/^jdbc:/i, "");
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(s);
  if (!schemeMatch) {
    const hostPort = /^(\[[^\]]+\]|[^:/]+)(?::(\d+))?$/.exec(s);
    if (!hostPort) return null;
    const host = stripUserinfo(hostPort[1].replace(/^\[|\]$/g, ""));
    if (!host) return null;
    return { host, port: hostPort[2] ? Number.parseInt(hostPort[2], 10) : undefined };
  }
  const scheme = schemeMatch[1].toLowerCase();
  let rest = schemeMatch[2];
  const at = rest.lastIndexOf("@");
  if (at !== -1) rest = rest.slice(at + 1);
  rest = rest.split("/")[0]?.split("?")[0] ?? rest;
  if (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end === -1) return null;
    const host = rest.slice(1, end);
    const portPart = rest.slice(end + 1);
    const port = portPart.startsWith(":") ? Number.parseInt(portPart.slice(1), 10) : undefined;
    return { host, port: Number.isFinite(port) ? port : undefined, scheme };
  }
  const colon = rest.lastIndexOf(":");
  if (colon === -1) return { host: rest, scheme };
  const host = rest.slice(0, colon);
  const port = Number.parseInt(rest.slice(colon + 1), 10);
  return { host, port: Number.isFinite(port) ? port : undefined, scheme };
}

function schemeToType(scheme: string | undefined): LocalMiddlewareType | undefined {
  if (!scheme) return undefined;
  const s = scheme.toLowerCase();
  if (s.includes("mysql") || s.includes("mariadb")) return "mysql";
  if (s.includes("postgres") || s === "postgresql+psycopg2") return "postgresql";
  if (s === "redis" || s === "rediss") return "redis";
  if (s === "mongodb" || s === "mongodb+srv") return "mongodb";
  if (s === "amqp" || s === "amqps" || s.includes("rabbit")) return "rabbitmq";
  if (s.includes("kafka")) return "kafka";
  if (s.includes("nacos")) return "nacos";
  return undefined;
}

function imageToType(image: string | undefined, serviceName: string): LocalMiddlewareType | undefined {
  const hay = `${image ?? ""} ${serviceName}`.toLowerCase();
  if (/\b(mysql|mariadb)\b/.test(hay)) return "mysql";
  if (/\bredis\b/.test(hay)) return "redis";
  if (/\bnacos\b/.test(hay)) return "nacos";
  if (/\b(postgres|postgresql)\b/.test(hay)) return "postgresql";
  if (/\brabbitmq\b/.test(hay)) return "rabbitmq";
  if (/\b(kafka|redpanda)\b/.test(hay)) return "kafka";
  if (/\b(mongo|mongodb)\b/.test(hay)) return "mongodb";
  return undefined;
}

function normalizeHost(host: string): string {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h === "*" ||
    h === "" ||
    h === "host.docker.internal"
  ) {
    return "127.0.0.1";
  }
  return h;
}

export function sanitizeMiddlewareRef(input: Partial<LocalMiddlewareRef> & { type: LocalMiddlewareType }): LocalMiddlewareRef | null {
  const type = input.type;
  const hostRaw = typeof input.host === "string" ? input.host : "";
  if (!isLocalHost(hostRaw) && hostRaw !== "127.0.0.1") return null;
  const port = typeof input.port === "number" ? input.port : Number.parseInt(String(input.port ?? ""), 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  const sourceFile = typeof input.sourceFile === "string" && input.sourceFile.trim() ? input.sourceFile.trim() : "";
  if (!sourceFile) return null;
  const name =
    typeof input.name === "string" && input.name.trim()
      ? input.name.trim()
      : middlewareDisplayName(type);
  const ref: LocalMiddlewareRef = {
    type,
    name,
    host: normalizeHost(hostRaw),
    port,
    sourceFile: sourceFile.split(path.sep).join("/"),
  };
  if (typeof input.serviceName === "string" && input.serviceName.trim()) {
    ref.serviceName = input.serviceName.trim();
  }
  return ref;
}

function addRef(
  out: LocalMiddlewareRef[],
  partial: Partial<LocalMiddlewareRef> & { type: LocalMiddlewareType }
): void {
  const ref = sanitizeMiddlewareRef(partial);
  if (!ref) return;
  const key = `${ref.type}|${ref.host}|${ref.port}|${ref.sourceFile}|${ref.serviceName ?? ""}`;
  if (out.some((x) => `${x.type}|${x.host}|${x.port}|${x.sourceFile}|${x.serviceName ?? ""}` === key)) {
    return;
  }
  out.push(ref);
}

function flattenObject(obj: unknown, prefix = "", acc: Record<string, unknown> = {}): Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return acc;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flattenObject(v, key, acc);
    else acc[key] = v;
  }
  return acc;
}

function skipSecret(key: string): boolean {
  return SECRET_KEY.test(key);
}

function extractFromFlatMap(map: Record<string, unknown>, sourceFile: string, out: LocalMiddlewareRef[]): void {
  const str = (key: string): string | undefined => {
    if (skipSecret(key)) return undefined;
    return resolvePlaceholder(map[key]);
  };
  const num = (key: string): number | undefined => {
    if (skipSecret(key)) return undefined;
    return parsePort(map[key]);
  };

  const pushUrl = (raw: unknown, fallbackType?: LocalMiddlewareType, fallbackName?: string) => {
    const ep = parseEndpointFromUrl(raw);
    if (!ep || !isLocalHost(ep.host)) return;
    const type = schemeToType(ep.scheme) ?? fallbackType;
    if (!type) return;
    addRef(out, {
      type,
      name: fallbackName ?? middlewareDisplayName(type),
      host: ep.host,
      port: ep.port ?? DEFAULT_PORTS[type === "docker-compose" ? "mysql" : type],
      sourceFile,
    });
  };

  pushUrl(map["spring.datasource.url"]);
  pushUrl(map["spring.datasource.jdbc-url"]);
  pushUrl(map["spring.datasource.jdbcUrl"]);
  pushUrl(map["spring.data.mongodb.uri"]);
  pushUrl(map["spring.data.mongodb.url"]);
  pushUrl(map["spring.redis.url"], "redis");
  pushUrl(map["spring.data.redis.url"], "redis");
  pushUrl(map["spring.rabbitmq.addresses"], "rabbitmq");
  pushUrl(map["spring.kafka.bootstrap-servers"], "kafka");
  pushUrl(map["spring.kafka.bootstrapServers"], "kafka");

  const jdbcUrl = str("spring.datasource.url") || str("spring.datasource.jdbc-url") || str("spring.datasource.jdbcUrl");
  if (jdbcUrl) pushUrl(jdbcUrl);

  const mysqlHost = str("spring.datasource.hostname") || str("mysql.host") || str("MYSQL_HOST");
  const mysqlPort = num("spring.datasource.port") || num("mysql.port") || num("MYSQL_PORT") || DEFAULT_PORTS.mysql;
  if (mysqlHost && isLocalHost(mysqlHost)) {
    addRef(out, { type: "mysql", name: "MySQL", host: mysqlHost, port: mysqlPort, sourceFile });
  }

  const redisHost =
    str("spring.data.redis.host") || str("spring.redis.host") || str("REDIS_HOST") || str("redis.host");
  const redisPort =
    num("spring.data.redis.port") || num("spring.redis.port") || num("REDIS_PORT") || DEFAULT_PORTS.redis;
  if (redisHost && isLocalHost(redisHost)) {
    addRef(out, { type: "redis", name: "Redis", host: redisHost, port: redisPort, sourceFile });
  }

  const nacosAddr =
    str("spring.cloud.nacos.discovery.server-addr") ||
    str("spring.cloud.nacos.discovery.serverAddr") ||
    str("spring.cloud.nacos.config.server-addr") ||
    str("spring.cloud.nacos.config.serverAddr") ||
    str("NACOS_ADDR") ||
    str("NACOS_SERVER_ADDR");
  if (nacosAddr) {
    for (const part of nacosAddr.split(",")) {
      const ep = parseEndpointFromUrl(part.trim().includes("://") ? part.trim() : `nacos://${part.trim()}`);
      const host = ep?.host || str("NACOS_HOST");
      const port = ep?.port || num("NACOS_PORT") || DEFAULT_PORTS.nacos;
      if (host && isLocalHost(host)) {
        addRef(out, { type: "nacos", name: "Nacos", host, port, sourceFile });
      }
    }
  }

  const pgHost =
    str("spring.datasource.host") || str("POSTGRES_HOST") || str("PGHOST") || str("postgres.host");
  const pgPort = num("POSTGRES_PORT") || num("PGPORT") || DEFAULT_PORTS.postgresql;
  if (pgHost && isLocalHost(pgHost) && (str("spring.datasource.url") ?? "").toLowerCase().includes("postgres")) {
    addRef(out, { type: "postgresql", name: "PostgreSQL", host: pgHost, port: pgPort, sourceFile });
  } else if (pgHost && isLocalHost(pgHost) && (str("POSTGRES_HOST") || str("PGHOST"))) {
    addRef(out, { type: "postgresql", name: "PostgreSQL", host: pgHost, port: pgPort, sourceFile });
  }

  const rabbitHost = str("spring.rabbitmq.host") || str("RABBITMQ_HOST");
  const rabbitPort = num("spring.rabbitmq.port") || num("RABBITMQ_PORT") || DEFAULT_PORTS.rabbitmq;
  if (rabbitHost && isLocalHost(rabbitHost)) {
    addRef(out, { type: "rabbitmq", name: "RabbitMQ", host: rabbitHost, port: rabbitPort, sourceFile });
  }

  const kafkaServers = str("spring.kafka.bootstrap-servers") || str("KAFKA_BOOTSTRAP_SERVERS") || str("KAFKA_BROKERS");
  if (kafkaServers) {
    for (const part of kafkaServers.split(",")) {
      const ep = parseEndpointFromUrl(part.trim().includes("://") ? part.trim() : `kafka://${part.trim()}`);
      if (ep?.host && isLocalHost(ep.host)) {
        addRef(out, {
          type: "kafka",
          name: "Kafka",
          host: ep.host,
          port: ep.port ?? DEFAULT_PORTS.kafka,
          sourceFile,
        });
      }
    }
  }

  const mongoHost = str("spring.data.mongodb.host") || str("MONGO_HOST") || str("MONGODB_HOST");
  const mongoPort = num("spring.data.mongodb.port") || num("MONGO_PORT") || num("MONGODB_PORT") || DEFAULT_PORTS.mongodb;
  if (mongoHost && isLocalHost(mongoHost)) {
    addRef(out, { type: "mongodb", name: "MongoDB", host: mongoHost, port: mongoPort, sourceFile });
  }

  pushUrl(map["DATABASE_URL"]);
  pushUrl(map["MYSQL_URL"], "mysql");
  pushUrl(map["REDIS_URL"], "redis");
  pushUrl(map["REDIS_ADDRESS"], "redis");
  pushUrl(map["RABBITMQ_URL"], "rabbitmq");
  pushUrl(map["AMQP_URL"], "rabbitmq");
  pushUrl(map["MONGO_URL"], "mongodb");
  pushUrl(map["MONGODB_URI"], "mongodb");
}

function extractFromSpringContent(content: string, filename: string, sourceFile: string, out: LocalMiddlewareRef[]): void {
  if (filename.endsWith(".properties")) {
    extractFromFlatMap(parsePropertiesContent(content), sourceFile, out);
    return;
  }
  let docs: YAML.Document[];
  try {
    docs = YAML.parseAllDocuments(content);
  } catch {
    return;
  }
  for (const doc of docs) {
    if (doc.errors && doc.errors.length > 0) continue;
    const data = doc.toJSON();
    if (!data || typeof data !== "object") continue;
    extractFromFlatMap(flattenObject(data), sourceFile, out);
  }
}

function parseComposePort(entry: unknown): { host: string; port: number } | null {
  if (typeof entry === "number") {
    if (entry <= 0 || entry > 65535) return null;
    return { host: "127.0.0.1", port: entry };
  }
  if (typeof entry === "string") {
    const s = entry.trim().replace(/\/(?:tcp|udp)$/i, "");
    if (!s) return null;
    const parts = s.split(":");
    if (parts.length === 1) {
      const port = parsePort(parts[0]);
      return port ? { host: "127.0.0.1", port } : null;
    }
    if (parts.length === 2) {
      const port = parsePort(parts[0]);
      return port ? { host: "127.0.0.1", port } : null;
    }
    if (parts.length >= 3) {
      const host = parts[0];
      const port = parsePort(parts[1]);
      if (!port) return null;
      if (!isLocalHost(host) && host !== "0.0.0.0" && host !== "*") return null;
      return { host: "127.0.0.1", port };
    }
  }
  if (entry && typeof entry === "object") {
    const o = entry as Record<string, unknown>;
    const published = parsePort(o.published ?? o.Published);
    if (!published) return null;
    const hostIp = typeof o.host_ip === "string" ? o.host_ip : typeof o.hostIp === "string" ? o.hostIp : "127.0.0.1";
    if (!isLocalHost(hostIp) && hostIp !== "0.0.0.0" && hostIp !== "*") return null;
    return { host: "127.0.0.1", port: published };
  }
  return null;
}

function extractFromComposeContent(content: string, sourceFile: string, out: LocalMiddlewareRef[]): void {
  let data: unknown;
  try {
    data = YAML.parse(content);
  } catch {
    return;
  }
  if (!data || typeof data !== "object") return;
  const services = (data as Record<string, unknown>).services;
  if (!services || typeof services !== "object") return;
  for (const [svcName, spec] of Object.entries(services as Record<string, unknown>)) {
    if (!spec || typeof spec !== "object") continue;
    const rec = spec as Record<string, unknown>;
    const image = resolvePlaceholder(rec.image) ?? "";
    const ports = rec.ports;
    const list = Array.isArray(ports) ? ports : [];
    const type = imageToType(image, svcName) ?? "docker-compose";
    for (const p of list) {
      const mapped = parseComposePort(p);
      if (!mapped) continue;
      addRef(out, {
        type,
        name: type === "docker-compose" ? svcName : middlewareDisplayName(type),
        host: mapped.host,
        port: mapped.port,
        sourceFile,
      });
    }
  }
}

function extractFromEnvContent(content: string, sourceFile: string, out: LocalMiddlewareRef[]): void {
  const map: Record<string, unknown> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || skipSecret(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  extractFromFlatMap(map, sourceFile, out);
}

async function collectConfigFiles(projectRoot: string): Promise<string[]> {
  const root = path.resolve(projectRoot);
  const files: string[] = [];
  const budget = { left: SCAN_MAX_FILES };
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const seen = new Set<string>();

  while (queue.length > 0 && budget.left > 0) {
    const { dir, depth } = queue.shift()!;
    const real = path.resolve(dir);
    if (seen.has(real)) continue;
    seen.add(real);
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = await fs.readdir(real, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (budget.left <= 0) break;
      const full = path.join(real, entry.name);
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith(".") && entry.name !== ".run") continue;
        if (depth < SCAN_MAX_DEPTH) queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isSpringApplicationConfigFile(entry.name) && !isComposeConfigFile(entry.name) && !isDotEnvConfigFile(entry.name)) {
        continue;
      }
      files.push(full);
      budget.left -= 1;
    }
  }
  return files;
}

function attachServiceNames(refs: LocalMiddlewareRef[], services: DiscoveredService[]): LocalMiddlewareRef[] {
  if (services.length === 0) return refs;
  return refs.map((ref) => {
    if (ref.serviceName) return ref;
    const src = ref.sourceFile.replace(/\\/g, "/");
    let best: DiscoveredService | undefined;
    let bestLen = -1;
    for (const s of services) {
      const mp = (s.modulePath || ".").replace(/\\/g, "/");
      if (!mp || mp === ".") continue;
      const prefix = mp.endsWith("/") ? mp : mp + "/";
      if ((src.startsWith(prefix) || src === mp) && mp.length > bestLen) {
        best = s;
        bestLen = mp.length;
      }
    }
    return best ? { ...ref, serviceName: best.name } : ref;
  });
}

/** Only the six safe fields — used before persist/log. */
export function stripUnsafeMiddlewareFields(refs: LocalMiddlewareRef[]): LocalMiddlewareRef[] {
  const out: LocalMiddlewareRef[] = [];
  for (const r of refs) {
    const clean = sanitizeMiddlewareRef({
      type: r.type,
      name: r.name,
      host: r.host,
      port: r.port,
      sourceFile: r.sourceFile,
      serviceName: r.serviceName,
    });
    if (clean) out.push(clean);
  }
  return out;
}

export async function extractLocalMiddleware(
  projectRoot: string,
  services: DiscoveredService[] = []
): Promise<LocalMiddlewareRef[]> {
  const root = path.resolve(projectRoot);
  const files = await collectConfigFiles(root);
  const out: LocalMiddlewareRef[] = [];
  for (const full of files) {
    const sourceFile = toPosixRel(root, full);
    const name = path.basename(full);
    let content = "";
    try {
      content = await fs.readFile(full, "utf8");
    } catch {
      continue;
    }
    if (!content) continue;
    if (isComposeConfigFile(name)) extractFromComposeContent(content, sourceFile, out);
    else if (isDotEnvConfigFile(name)) extractFromEnvContent(content, sourceFile, out);
    else extractFromSpringContent(content, name, sourceFile, out);
  }
  return stripUnsafeMiddlewareFields(attachServiceNames(out, services));
}

/** For unit tests: extract from in-memory file contents. */
export function extractMiddlewareFromContents(
  files: Array<{ sourceFile: string; content: string }>,
  services: DiscoveredService[] = []
): LocalMiddlewareRef[] {
  const out: LocalMiddlewareRef[] = [];
  for (const file of files) {
    const name = path.posix.basename(file.sourceFile.replace(/\\/g, "/"));
    if (isComposeConfigFile(name)) extractFromComposeContent(file.content, file.sourceFile, out);
    else if (isDotEnvConfigFile(name)) extractFromEnvContent(file.content, file.sourceFile, out);
    else if (isSpringApplicationConfigFile(name)) extractFromSpringContent(file.content, name, file.sourceFile, out);
  }
  return stripUnsafeMiddlewareFields(attachServiceNames(out, services));
}
