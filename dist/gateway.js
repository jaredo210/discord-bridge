// discord-bridge gateway worker: holds the Discord connection, applies allowlists and limits, routes @mentions.
// Adapted from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT), src/gateway.ts, src/filters.ts.
// Never posts to Discord.
import { GatewayClient } from "./gw-client.js";
import { bindingForChannel, loadConfig } from "./config.js";
import { dedupeSize, humanRatePerChannel, humanRatePerUser, humanRateWindowMs } from "./constants.js";
import { nowMs } from "./clock.js";
import { apiBase, DiscordApi } from "./discord-api.js";
import { Logger } from "./log.js";
import { checkAndReserveNamedWake, resetDiscussion } from "./state.js";
import { ensureRuntimeDir, scrubSecretEnv } from "./secrets.js";
import { locate } from "./threads.js";
import { postWake } from "./webhook.js";
class Dedupe {
    ids = [];
    set = new Set();
    seen(id) {
        if (this.set.has(id))
            return true;
        this.set.add(id);
        this.ids.push(id);
        if (this.ids.length > dedupeSize) {
            const old = this.ids.shift();
            if (old)
                this.set.delete(old);
        }
        return false;
    }
}
class SlidingLimit {
    hits = new Map();
    allow(key, max, now) {
        const arr = (this.hits.get(key) ?? []).filter((t) => now - t < humanRateWindowMs);
        if (arr.length >= max) {
            this.hits.set(key, arr);
            return false;
        }
        arr.push(now);
        this.hits.set(key, arr);
        return true;
    }
}
// Per-key mutex (upstream per-channel mutex).
function createMutex() {
    const locks = new Map();
    return async function run(key, fn) {
        const prev = locks.get(key) ?? Promise.resolve();
        let release = () => { };
        const cur = new Promise((r) => { release = r; });
        const tail = prev.then(() => cur);
        locks.set(key, tail);
        await prev;
        try {
            return await fn();
        }
        finally {
            release();
            if (locks.get(key) === tail)
                locks.delete(key);
        }
    };
}
export async function runGateway() {
    let cfg;
    let runtime;
    try {
        cfg = loadConfig({ needWebhooks: true });
        runtime = ensureRuntimeDir(cfg.install);
    }
    catch (e) {
        process.stderr.write(`discord-bridge gateway refused to start: ${e.message}\n`);
        process.exit(2);
    }
    const log = new Logger(runtime);
    scrubSecretEnv(cfg.secretEnvNames);
    log.rotate();
    const api = new DiscordApi(cfg.token, apiBase());
    let selfId = "";
    const dedupe = new Dedupe();
    const userLimit = new SlidingLimit();
    const channelLimit = new SlidingLimit();
    const mutex = createMutex();
    const client = new GatewayClient(api, cfg.token, {
        onReady: (id) => onReady(id),
        onMessageCreate: (m) => {
            void handle(m).catch((e) => {
                log.write("error", { message_id: m.id, reason: e.message?.slice(0, 120) });
            });
        },
        onDebug: (t) => log.write("gateway-debug", { reason: t }),
        onResumed: () => log.write("gateway-resumed", { bot: cfg.bot }),
    });
    function onReady(id) {
        selfId = id;
        if (cfg.namedBots.includes(selfId)) {
            log.write("startup-refused", { reason: "own-bot-id-in-named-bots" });
            process.stderr.write("discord-bridge gateway refused to start: our own bot user id is in named_bots\n");
            client.stop();
            process.exit(2);
        }
        log.write("gateway-ready", { bot: cfg.bot, channels: cfg.channelIds.length, named_bots: cfg.namedBots.length });
    }
    async function handle(message) {
        const author = message.author;
        const authorId = author?.id ?? "";
        const isWebhook = Boolean(message.webhook_id);
        const isBot = Boolean(author?.bot);
        const base = { guild_id: message.guild_id, channel_id: message.channel_id, message_id: message.id, author_id: authorId };
        // Rule 1: author check
        let authorKind;
        if (authorId && authorId === selfId) {
            log.write("drop", { ...base, author_kind: "ignored bot", reason: "own-message" });
            return;
        }
        if (isWebhook) {
            log.write("drop", { ...base, author_kind: "ignored bot", reason: "webhook-message" });
            return;
        }
        if (isBot) {
            if (!cfg.namedBots.includes(authorId)) {
                log.write("drop", { ...base, author_kind: "ignored bot", reason: "unnamed-bot" });
                return;
            }
            authorKind = "named_bot";
        }
        else {
            authorKind = "human";
        }
        // Rule 2: server channel, not DM
        if (!message.guild_id) {
            log.write("drop", { ...base, author_kind: authorKind, reason: "dm" });
            return;
        }
        // Rule 3: guild allowlist
        if (message.guild_id !== cfg.guildId) {
            log.write("drop", { ...base, author_kind: authorKind, reason: "guild-not-allowlisted" });
            return;
        }
        // Rule 4: bound, enabled channel, or a thread whose parent is one
        const loc = await locate(api, message.channel_id, selfId);
        let parent;
        let threadId;
        if (loc.kind === "channel") {
            parent = loc.channelId;
        }
        else if (loc.kind === "thread") {
            threadId = loc.threadId;
            if (!loc.parentId) {
                log.write("drop", { ...base, author_kind: authorKind, reason: "thread-without-parent" });
                return;
            }
            parent = loc.parentId;
        }
        else if (loc.kind === "forum-post") {
            log.write("drop", { ...base, author_kind: authorKind, reason: "forum-post-excluded" });
            return;
        }
        else {
            log.write("drop", { ...base, author_kind: authorKind, reason: loc.reason });
            return;
        }
        const binding = bindingForChannel(cfg, parent);
        if (!binding || !cfg.channelIds.includes(parent)) {
            log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, author_kind: authorKind, reason: threadId ? "thread-parent-unbound" : "channel-unbound" });
            return;
        }
        if (!binding.enabled) {
            log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, author_kind: authorKind, reason: "binding-disabled" });
            return;
        }
        if (loc.kind === "thread") {
            if (!loc.readable) {
                log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, author_kind: authorKind, reason: "thread-not-readable" });
                return;
            }
            if (loc.archived) {
                log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, author_kind: authorKind, reason: "thread-archived" });
                return;
            }
            if (loc.locked) {
                log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, author_kind: authorKind, reason: "thread-locked" });
                return;
            }
        }
        // Rule 5: direct @mention only
        // Direct user mention only: @everyone/@here and role mentions do not count, and neither do replies or name words.
        const mentioned = (message.mentions ?? []).some((u) => u.id === selfId);
        if (!mentioned) {
            log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind, reason: "no-mention" });
            return;
        }
        await mutex(parent, async () => {
            const now = nowMs(runtime);
            // Dedupe
            if (dedupe.seen(message.id)) {
                log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind, reason: "duplicate" });
                return;
            }
            if (authorKind === "human") {
                // A person's @mention resets the discussion for this bound channel (and lifts a stop). Rolling count untouched.
                resetDiscussion(runtime, parent, now);
            }
            else {
                const check = checkAndReserveNamedWake(runtime, parent, message.id, now);
                if (!check.allow) {
                    log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind, named_bot_id: authorId, reason: check.reason });
                    return;
                }
            }
            // Human limits (outer cap for everyone), counted per bound parent channel
            if (!userLimit.allow(`${parent}:${authorId}`, humanRatePerUser, now)) {
                log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind, reason: "human-limit-user" });
                return;
            }
            if (!channelLimit.allow(parent, humanRatePerChannel, now)) {
                log.write("drop", { ...base, thread_id: threadId, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind, reason: "human-limit-channel" });
                return;
            }
            const hook = cfg.webhooks.get(binding.bot);
            if (!hook) {
                log.write("drop", { ...base, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind, reason: "no-webhook" });
                return;
            }
            const payload = {
                v: 1,
                bot: binding.bot,
                guild_id: message.guild_id,
                channel_id: parent,
                message_id: message.id,
                sent_at: new Date(now).toISOString(),
                author_kind: authorKind,
            };
            if (threadId)
                payload.thread_id = threadId;
            const res = await postWake(hook.url, payload, hook.secret, {});
            log.write(res.ok ? "wake" : "wake-failed", {
                ...base, thread_id: threadId, parent_channel_id: parent, bot: binding.bot, author_kind: authorKind,
                status: res.status, attempts: res.attempts, decision: res.ok ? "wake" : "wake-failed",
            });
        });
    }
    const stop = () => {
        log.write("gateway-stop", {});
        client.stop();
        process.exit(0);
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    try {
        await client.start();
    }
    catch (e) {
        log.write("gateway-login-failed", { reason: e.message?.slice(0, 120) });
        process.exit(1);
    }
}
if (process.argv[1] && /gateway\.js$/.test(process.argv[1])) {
    void runGateway();
}
