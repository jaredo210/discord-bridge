// discord-bridge: secrets come only from environment variables (vault environment secrets on a Grok Bot computer).
// Secret files are never opened, and a secret is never written to a file.
// ~/.discord-bridge/ holds non-secret settings (instances/) and per-bot runtime state and logs (<bot>/runtime/).
// Adapted in part from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT).
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export class SecretError extends Error {}

// Reads a required secret from the environment, trimmed. The error names the variable only, never a value.
export function readSecretEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new SecretError(`required environment variable ${name} is missing or empty`);
  return value;
}

// Base folder: always ~/.discord-bridge/ (HOME).
export function stateBaseDir(): string {
  return join(homedir(), ".discord-bridge");
}

// A bot <bot> keeps its state in ~/.discord-bridge/<bot>/runtime/.
// <bot> must already be a validated bot name ([a-z0-9-]{1,32}, not reserved).
export function botRuntimeDir(bot: string): string {
  return join(stateBaseDir(), bot, "runtime");
}

export function ensureRuntimeDir(bot: string): string {
  if (!/^[a-z0-9-]{1,32}$/.test(bot) || bot === "runtime" || bot === "instances" || bot === "default") throw new SecretError("invalid bot name");
  const base = stateBaseDir();
  mkdirSync(base, { recursive: true, mode: 0o700 });
  mkdirSync(join(base, bot), { recursive: true, mode: 0o700 });
  const dir = botRuntimeDir(bot);
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new SecretError("runtime path is not a plain directory");
  } catch (e) {
    if (e instanceof SecretError) throw e;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

// After reading, the process removes the secret variables it read from its own environment.
export function scrubSecretEnv(names: string[], env: NodeJS.ProcessEnv = process.env): void {
  for (const n of names) delete env[n];
}
