// Adapted from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT), src/redact.ts. Extended with webhook URLs.
const secretPatterns: RegExp[] = [
  /cursor_[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b[MN][A-Za-z0-9_-]{23}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27}\b/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /ghs_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /api-key=[^&\s"]+/gi,
  /"(?:stamperKey|privateKey|secretKey|sessionToken|refreshToken|DISCORD_TOKEN)"\s*:\s*"[^"]+"/gi,
  /Bot\s+[A-Za-z0-9._-]{50,}/g,
  /https:\/\/(?:[a-z0-9-]+\.)*discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\S+/gi,
];

export function redactSecrets(text: string): string {
  let next = text;
  for (const pattern of secretPatterns) next = next.replace(pattern, "[redacted]");
  return next;
}

// Removes exact known secret values (loaded secret files) from text.
export function redactKnown(text: string, known: (string | undefined)[]): string {
  let next = text;
  for (const k of known) {
    if (k && k.length >= 6) next = next.split(k).join("[redacted]");
  }
  return next;
}
