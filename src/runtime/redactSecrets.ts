export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s,;"']+/gi, "$1[REDACTED]")
    .replace(/(\b(?:token|password|passwd|secret|api_?key|github_token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:ghp_|sk-)[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/(jdbc:oracle:thin:)[^/@\s]+\/[^@\s]+@/gi, "$1[REDACTED]@")
    .replace(/(:\/\/)[^\s/@]+:[^\s/@]*@/g, "$1[REDACTED]@");
}
