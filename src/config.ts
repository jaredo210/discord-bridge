// discord-bridge setup inputs: one named setup per bot. Any number of bots; there is no cap.
// Each bot is named by DISCORD_BRIDGE_BOT, or by the CLI's --bot when DISCORD_BRIDGE_BOT is not set and
// ~/.discord-bridge/instances/<bot>.json exists. Settings come from that file.
// Secrets are read from environment variables only, and only from that bot's own three names.
import { existsSync, readFileSync } from "node:fs";

import { join } from "node:path";
import { isSnowflake, parseSnowflakeList } from "./ids.ts";
import { readSecretEnv, stateBaseDir } from "./secrets.ts";
import { parseWebhookUrl } from "./webhook-url.ts";

export type Binding = {
  channel_id: string;
  bot: string;
  enabled: boolean;
};

export type BotWebhook = { bot: string; url: string; secret: string };

export type AppConfig = {
  bot: string; // the bot name
  install: string; // same as bot (kept for the runtime folder helpers)
  guildId: string;
  channelIds: string[];
  bindings: Binding[]; // one row per listed channel, all for this bot
  namedBots: string[];
  stateDir: string; // ~/.discord-bridge
  token: string;
  webhooks: Map<string, BotWebhook>; // by bot name; gateway only
  secretEnvNames: string[]; // names of the secret variables this process read (names only)
  settingsFileLoaded: boolean;
};

export class ConfigError extends Error {}

export const BOT_ENV = "DISCORD_BRIDGE_BOT";
const botNamePattern = /^[a-z0-9-]{1,32}$/;
const reservedBotNames = new Set(["runtime", "instances", "default"]);

function envVal(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

export function isValidBotName(name: string): boolean {
  return botNamePattern.test(name) && !reservedBotNames.has(name);
}

// Why a bot name is not valid, or null when it is.
export function botNameProblem(name: string | undefined): string | null {
  if (name === undefined || name === "") return "bot name is missing";
  if (!botNamePattern.test(name)) return "bot name must be 1 to 32 characters of lowercase letters, digits and hyphens";
  if (reservedBotNames.has(name)) return "bot name " + name + " is reserved";
  return null;
}

// Secret variable names for a bot. <BOT> is the bot name uppercased, "-" -> "_".
export function botSecretNames(bot: string): { token: string; url: string; secret: string } {
  const up = bot.toUpperCase().replace(/-/g, "_");
  return { token: up + "_DISCORD_TOKEN", url: up + "_GROK_WEBHOOK_URL", secret: up + "_GROK_WEBHOOK_SECRET" };
}

// Non-secret settings folder: ~/.discord-bridge/instances/
export function instancesDir(): string {
  return join(stateBaseDir(), "instances");
}

export function instanceFilePath(bot: string): string {
  return join(instancesDir(), bot + ".json");
}

function validateNamedList(ids: unknown[], label: string): string[] {
  const seen = new Set<string>();
  for (const id of ids) {
    if (!isSnowflake(id)) throw new ConfigError(`${label}: every user_id must be a Discord snowflake`);
    if (seen.has(id)) throw new ConfigError(`${label}: duplicate user_id`);
    seen.add(id);
  }
  return [...seen];
}

export type InstanceSettings = { guildId: string; channelIds: string[]; namedBots: string[] };

const instanceKeys = new Set(["bot", "guild_id", "channel_ids", "named_bot_ids"]);

export function loadInstanceFile(path: string, bot: string, env: NodeJS.ProcessEnv): InstanceSettings {
  const label = "settings file instances/" + bot + ".json";
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { throw new ConfigError(label + " cannot be read"); }
  // A settings file never holds secrets: refuse if it contains any secret value present in this environment.
  for (const [k, v] of Object.entries(env)) {
    const val = v?.trim();
    if (val && val.length >= 8 && /(TOKEN|SECRET|PASSWORD|KEY)/.test(k) && raw.includes(val)) {
      throw new ConfigError(label + " contains a secret value");
    }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new ConfigError(label + " is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ConfigError(label + " is not a JSON object");
  const obj = parsed as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (/_env$/i.test(k)) throw new ConfigError(label + " has a key ending in _env");
    if (!instanceKeys.has(k)) throw new ConfigError(label + " has an unknown key");
    if (/(token|secret|webhook|password)/i.test(k)) throw new ConfigError(label + " has a secret-like key");
  }
  if (obj.bot !== bot) throw new ConfigError(label + ' "bot" differs from the bot name');
  if (!isSnowflake(obj.guild_id)) throw new ConfigError(label + " guild_id must be a Discord snowflake");
  if (!Array.isArray(obj.channel_ids) || obj.channel_ids.length === 0) throw new ConfigError(label + " channel_ids must be a non-empty array");
  const ids = new Set<string>();
  for (const id of obj.channel_ids) {
    if (!isSnowflake(id)) throw new ConfigError(label + " channel_ids must be Discord snowflakes");
    ids.add(id);
  }
  let namedBots: string[] = [];
  if (obj.named_bot_ids !== undefined) {
    if (!Array.isArray(obj.named_bot_ids)) throw new ConfigError(label + " named_bot_ids must be an array");
    namedBots = validateNamedList(obj.named_bot_ids, label + " named_bot_ids");
  }
  return { guildId: obj.guild_id, channelIds: [...ids], namedBots };
}

export type LoadOptions = { needWebhooks: boolean; env?: NodeJS.ProcessEnv; cliBot?: string };

// Decides which bot this process is. Throws when no valid bot can be named.
export function resolveBot(env: NodeJS.ProcessEnv, cliBot: string | undefined): string {
  const rawBot = env[BOT_ENV];
  if (rawBot !== undefined) {
    const name = rawBot.trim();
    const problem = botNameProblem(name);
    if (problem) throw new ConfigError(BOT_ENV + ": " + problem);
    if (cliBot !== undefined && cliBot !== name) throw new ConfigError("--bot must be " + name + " for this bot");
    return name;
  }
  // Fresh shell (for example a routine run): DISCORD_BRIDGE_BOT not set; --bot names an existing settings file.
  if (cliBot !== undefined) {
    const problem = botNameProblem(cliBot);
    if (problem) throw new ConfigError("--bot: " + problem);
    if (existsSync(instanceFilePath(cliBot))) return cliBot;
    throw new ConfigError("no settings file instances/" + cliBot + ".json; run setup for --bot " + cliBot + " first");
  }
  throw new ConfigError(BOT_ENV + " is not set and no --bot was given");
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

function channelIdsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return [...new Set<string>([
    ...parseSnowflakeList(envVal(env, "DISCORD_CHANNEL_IDS"), "DISCORD_CHANNEL_IDS"),
    ...parseSnowflakeList(envVal(env, "DISCORD_CHANNEL_ID"), "DISCORD_CHANNEL_ID"),
  ])];
}

export function loadConfig(opts: LoadOptions): AppConfig {
  const env = opts.env ?? process.env;
  const bot = resolveBot(env, opts.cliBot);
  const names = botSecretNames(bot);
  const fp = instanceFilePath(bot);
  if (!existsSync(fp)) throw new ConfigError("no settings file instances/" + bot + ".json; run setup for bot " + bot + " first");
  const file = loadInstanceFile(fp, bot, env);

  const envGuild = envVal(env, "DISCORD_GUILD_ID");
  if (envGuild && envGuild !== file.guildId) throw new ConfigError("DISCORD_GUILD_ID differs from the settings file");
  const envHasChannels = Boolean(envVal(env, "DISCORD_CHANNEL_IDS") || envVal(env, "DISCORD_CHANNEL_ID"));
  if (envHasChannels && !sameSet(channelIdsFromEnv(env), file.channelIds)) throw new ConfigError("DISCORD_CHANNEL_IDS differs from the settings file");

  // Only this bot's own secret names are read. Other bots' names are ignored.
  const token = readSecretEnv(env, names.token);
  const secretEnvNames: string[] = [names.token];
  const bindings: Binding[] = file.channelIds.map((channel_id) => ({ channel_id, bot, enabled: true }));
  const webhooks = new Map<string, BotWebhook>();
  if (opts.needWebhooks) {
    const url = parseWebhookUrl(readSecretEnv(env, names.url));
    const secret = readSecretEnv(env, names.secret);
    secretEnvNames.push(names.url, names.secret);
    webhooks.set(bot, { bot, url, secret });
  }
  return {
    bot, install: bot, guildId: file.guildId, channelIds: file.channelIds, bindings, namedBots: file.namedBots,
    stateDir: stateBaseDir(), token, webhooks, secretEnvNames, settingsFileLoaded: true,
  };
}

// Names of the secret environment variables this bot's worker needs (supervisor allowlist).
export function workerSecretNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const rawBot = env[BOT_ENV]?.trim();
  if (rawBot && isValidBotName(rawBot)) {
    const n = botSecretNames(rawBot);
    return [n.token, n.url, n.secret];
  }
  return [];
}

export function bindingForChannel(cfg: AppConfig, channelId: string): Binding | undefined {
  return cfg.bindings.find((b) => b.channel_id === channelId);
}

// Re-reads only the named_bot_ids list (used by the CLI at reply time so a removal is seen without restart).
export function currentNamedBots(env: NodeJS.ProcessEnv = process.env): string[] {
  return loadConfig({ needWebhooks: false, env }).namedBots;
}

