/** Filename matchers for local middleware config files (no YAML/IO). */

const SPRING_APP_FILE = /^application.*\.(yml|yaml|properties)$/i;
const COMPOSE_FILE = /^(docker-compose(\..+)?|compose(\..+)?)\.(yml|yaml)$/i;
const ENV_FILES = new Set([".env", ".env.local", ".env.development"]);

export function isSpringApplicationConfigFile(name: string): boolean {
  return SPRING_APP_FILE.test(name);
}

export function isComposeConfigFile(name: string): boolean {
  return COMPOSE_FILE.test(name);
}

export function isDotEnvConfigFile(name: string): boolean {
  return ENV_FILES.has(name);
}

export function isMiddlewareConfigFile(name: string): boolean {
  return isSpringApplicationConfigFile(name) || isComposeConfigFile(name) || isDotEnvConfigFile(name);
}
