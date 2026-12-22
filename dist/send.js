// discord-bridge send (Revision 2): start a message in one of this bot's listed channels, in one of its threads,
// or in a new public thread, optionally mentioning up to 5 server members (people, or listed bots).
// Text only. Mentions written in the text are always removed; only --mention can ping.
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { discordChunkLimit, maxReplyTextBytes, newThreadAutoArchiveMinutes, sendMaxMentions } from "./constants.js";
import { nowMs } from "./clock.js";
import { splitDiscordText } from "./chunk.js";
import { ChannelType, DiscordApiError } from "./discord-api.js";
import { isSnowflake } from "./ids.js";
import { redactKnown, redactSecrets } from "./redact.js";
import { commitSend, releaseSend, reserveSend } from "./state.js";
import { locate } from "./threads.js";
export class SendRefuse extends Error {
}
// Same mention stripping as reply.
function cleanMentions(text) {
    return text
        .replace(/<@[!&]?\d+>/g, "")
        .replace(/@everyone/gi, "everyone")
        .replace(/@here/gi, "here");
}
function readTextFile(path) {
    let st;
    try {
        st = lstatSync(path);
    }
    catch {
        throw new SendRefuse("--text-file cannot be read");
    }
    if (!st.isFile())
        throw new SendRefuse("--text-file must be a regular file");
    if (st.size > maxReplyTextBytes)
        throw new SendRefuse("--text-file is too large");
    const fd = openSync(path, "r");
    try {
        const buf = Buffer.alloc(st.size);
        readSync(fd, buf, 0, st.size, 0);
        return buf.toString("utf8");
    }
    finally {
        closeSync(fd);
    }
}
function parseMentions(raw) {
    const out = [];
    for (const part of raw.split(",")) {
        const id = part.trim();
        if (!isSnowflake(id))
            throw new SendRefuse("--mention must be 1 to 5 Discord user IDs (digits only), separated by commas");
        if (!out.includes(id))
            out.push(id);
    }
    if (out.length === 0)
        throw new SendRefuse("--mention needs at least one user ID");
    if (out.length > sendMaxMentions)
        throw new SendRefuse("--mention allows at most " + sendMaxMentions + " different user IDs");
    return out;
}
function checkThreadName(raw) {
    const name = raw.trim();
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(raw.replace(/^[\s]+|[\s]+$/g, "")))
        throw new SendRefuse("--new-thread name must not contain control characters or newlines");
    const len = [...name].length;
    if (len < 1)
        throw new SendRefuse("--new-thread name is empty");
    if (len > 100)
        throw new SendRefuse("--new-thread name is longer than 100 characters");
    return name;
}
export async function runSend(api, cfg, args, runtime, log) {
    const base = { action: "send", bot: cfg.bot, guild_id: cfg.guildId, channel_id: args.channel };
    try {
        if (!args.bot)
            throw new SendRefuse("--bot is required");
        if (args.bot !== cfg.bot)
            throw new SendRefuse("--bot is not this bot's name");
        if (!args.channel)
            throw new SendRefuse("--channel is required");
        if (!args.textFile)
            throw new SendRefuse("--text-file is required");
        if (!isSnowflake(args.channel))
            throw new SendRefuse("--channel must be a Discord snowflake");
        if (args.thread !== undefined && !isSnowflake(args.thread))
            throw new SendRefuse("--thread must be a Discord snowflake");
        if (args.thread !== undefined && args.newThread !== undefined)
            throw new SendRefuse("--thread and --new-thread cannot be used together");
        const channel = args.channel;
        if (!cfg.channelIds.includes(channel))
            throw new SendRefuse("--channel is not one of this bot's listed channels");
        const known = [cfg.token];
        let text = readTextFile(args.textFile);
        if (!text.trim())
            throw new SendRefuse("--text-file is empty or only whitespace");
        text = cleanMentions(redactKnown(redactSecrets(text), known)).trim();
        if (!text)
            throw new SendRefuse("--text-file has no text left after mentions are removed");
        const newName = args.newThread !== undefined ? checkThreadName(args.newThread) : undefined;
        const mentionIds = args.mention !== undefined ? parseMentions(args.mention) : [];
        const self = await api.me();
        const selfId = self.id;
        // --channel must be a text or announcement channel in this bot's server, not a thread.
        const chanLoc = await locate(api, channel, selfId);
        if (chanLoc.kind !== "channel")
            throw new SendRefuse("--channel must be a listed text or announcement channel, not a thread");
        if (chanLoc.guildId !== cfg.guildId)
            throw new SendRefuse("--channel is not in this bot's server");
        const chanInfo = await api.channel(channel);
        let threadId = null;
        if (args.thread !== undefined) {
            base.thread_id = args.thread;
            const loc = await locate(api, args.thread, selfId);
            if (loc.kind !== "thread")
                throw new SendRefuse(loc.kind === "other" && loc.reason === "thread-not-readable" ? "--thread is not readable (it may be a private thread this bot is not in)" : "--thread is not a thread");
            if (loc.parentId !== channel)
                throw new SendRefuse("the thread's parent is not --channel");
            if (loc.guildId !== undefined && loc.guildId !== cfg.guildId)
                throw new SendRefuse("thread is not in this bot's server");
            if (!loc.readable)
                throw new SendRefuse("thread-not-readable (private thread this bot is not in)");
            if (loc.archived)
                throw new SendRefuse("thread-archived");
            if (loc.locked)
                throw new SendRefuse("thread-locked");
            threadId = loc.threadId;
        }
        if (newName !== undefined && chanInfo.type !== ChannelType.GuildText) {
            throw new SendRefuse("--new-thread works only in a text channel; this channel does not support starting a public thread");
        }
        // Mentions: every ID must be a member of this bot's server; bots only if listed in named_bot_ids; never itself.
        let mentionsListedBot = false;
        for (const id of mentionIds) {
            if (id === selfId)
                throw new SendRefuse("--mention cannot include this bot's own user ID");
            let member;
            try {
                member = await api.guildMember(cfg.guildId, id);
            }
            catch (e) {
                if (e instanceof DiscordApiError && e.status === 404)
                    throw new SendRefuse("--mention user " + id + " is not a member of this bot's server");
                throw e;
            }
            if (member.user?.bot === true) {
                if (!cfg.namedBots.includes(id))
                    throw new SendRefuse("--mention bot " + id + " is not in this bot's named_bot_ids list");
                mentionsListedBot = true;
            }
        }
        base.mentioned_user_ids = mentionIds.join(",");
        // Limits, checked and recorded before any thread is created or message posted.
        const now = nowMs(runtime);
        const reserved = reserveSend(runtime, channel, mentionsListedBot, now);
        if (!reserved.ok) {
            const why = reserved.reason === "send-rate"
                ? "send rate limit reached (6 sends per listed channel per 3 minutes)"
                : reserved.reason === "bot2bot-rate"
                    ? "bot-to-bot limit reached (4 per rolling 5 minutes)"
                    : "bot-to-bot discussion limit reached (8 per discussion)";
            throw new SendRefuse(why);
        }
        const reservation = reserved.reservation;
        const chunks = splitDiscordText(text, discordChunkLimit);
        if (mentionIds.length)
            chunks[0] = mentionIds.map((id) => "<@" + id + ">").join(" ") + " " + chunks[0];
        const posted = [];
        let newThread = false;
        try {
            if (newName !== undefined) {
                const created = await api.createThread(channel, { name: newName, type: ChannelType.PublicThread, auto_archive_duration: newThreadAutoArchiveMinutes });
                if (!created || !isSnowflake(created.id))
                    throw new Error("thread was not created");
                threadId = created.id;
                newThread = true;
            }
            const postTo = threadId ?? channel;
            for (let i = 0; i < chunks.length; i += 1) {
                const allowed = { parse: [], roles: [], replied_user: false };
                if (mentionIds.length && i === 0)
                    allowed.users = mentionIds;
                const msg = await api.postMessage(postTo, { content: chunks[i], allowed_mentions: allowed });
                posted.push(msg.id);
            }
        }
        catch (e) {
            if (posted.length === 0)
                releaseSend(runtime, reservation);
            else
                commitSend(runtime, reservation, nowMs(runtime));
            const detail = e instanceof DiscordApiError ? "Discord REST error " + e.status : e.message;
            throw new SendRefuse((newName !== undefined && !newThread ? "thread create failed: " : "post failed: ") + detail
                + (newThread && posted.length === 0 && threadId ? " (the new thread " + threadId + " was created but the message was not posted)" : ""));
        }
        commitSend(runtime, reservation, nowMs(runtime));
        log.write("send", {
            ...base, thread_id: threadId, message_id: posted[0], new_thread: newThread, mentioned_user_ids: mentionIds.join(","),
            decision: "send", chunks: posted.length, bot2bot_counted: mentionsListedBot,
        });
        const out = { ok: true, bot: cfg.bot, guild_id: cfg.guildId, channel_id: channel, message_id: posted[0] };
        if (posted.length > 1)
            out.message_ids = posted;
        if (threadId)
            out.thread_id = threadId;
        out.new_thread = newThread;
        out.mentioned_user_ids = mentionIds;
        process.stdout.write(JSON.stringify(out) + "\n");
        return 0;
    }
    catch (e) {
        const reason = e instanceof SendRefuse ? e.message : e.message;
        log.write("send", { ...base, decision: "refuse", reason: String(reason).slice(0, 200) });
        process.stderr.write("discord-bridge send refused: " + reason + "\n");
        return 3;
    }
}
