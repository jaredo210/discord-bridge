// discord-bridge setup: writes ~/.discord-bridge/instances/<bot>.json for one bot.
// Non-interactive: it never asks a question and never loops for another answer.
//   discord-bridge setup --bot <bot> --server <server id> --channels <name or id>[,<name or id>...] [--replace]
// Reads only that bot's own token, <BOT>_DISCORD_TOKEN. Never prints a secret value.
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botNameProblem, botSecretNames, instanceFilePath, instancesDir, BOT_ENV } from "./config.js";
import { apiBase, ChannelType, DiscordApi, DiscordApiError } from "./discord-api.js";
const usage = "Usage: discord-bridge setup --bot <bot> --server <server id> --channels <name or id>[,<name or id>...] [--replace]";
function parseSetupArgs(argv) {
    const out = { replace: false };
    for (let i = 0; i < argv.length; i += 1) {
        const k = argv[i];
        if (k === "--replace") {
            if (out.replace)
                throw new Error("duplicate option --replace");
            out.replace = true;
            continue;
        }
        const key = k === "--bot" ? "bot" : k === "--server" ? "server" : k === "--channels" ? "channels" : null;
        if (!key)
            throw new Error(`unknown option ${k}`);
        const v = argv[i + 1];
        if (v === undefined)
            throw new Error(`missing value for ${k}`);
        if (out[key] !== undefined)
            throw new Error(`duplicate option ${k}`);
        out[key] = v;
        i += 1;
    }
    return out;
}
function stop(reason, extra = []) {
    process.stderr.write("discord-bridge setup stopped: " + reason + "\n");
    for (const line of extra)
        process.stderr.write(line + "\n");
    process.stderr.write("Nothing was written.\n");
    return 2;
}
function isTextLike(c) {
    return c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement;
}
function cleanName(s) {
    return (s ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 100);
}
export async function runSetup(argv) {
    let args;
    try {
        args = parseSetupArgs(argv);
    }
    catch (e) {
        return stop(e.message, [usage]);
    }
    // 1. bot name
    if (args.bot === undefined)
        return stop("--bot is required", [usage]);
    const problem = botNameProblem(args.bot);
    if (problem)
        return stop("--bot: " + problem);
    const bot = args.bot;
    const envBot = process.env[BOT_ENV];
    if (envBot !== undefined && envBot.trim() !== bot)
        return stop("--bot must equal " + BOT_ENV + " when " + BOT_ENV + " is set");
    // 2. only this bot's token
    const names = botSecretNames(bot);
    const token = process.env[names.token]?.trim();
    const tokenSet = Boolean(token);
    if (!token)
        return stop("required environment variable " + names.token + " is missing or empty");
    // 3. server id
    if (args.server === undefined)
        return stop("--server is required", [usage]);
    const server = args.server.trim();
    if (!/^\d{17,20}$/.test(server))
        return stop("--server must be a Discord server ID (17-20 digits)");
    if (args.channels === undefined)
        return stop("--channels is required", [usage]);
    // 4. trim spaces, remove one leading #
    const entries = args.channels.split(",").map((e) => {
        const t = e.trim();
        return t.startsWith("#") ? t.slice(1).trim() : t;
    });
    if (entries.length === 0 || entries.some((e) => e === ""))
        return stop("--channels has an empty entry");
    // 13. existing settings file (checked before any network call)
    const target = instanceFilePath(bot);
    if (existsSync(target) && !args.replace)
        return stop("settings file " + target + " already exists; add --replace to rewrite it");
    const api = new DiscordApi(token, apiBase());
    delete process.env[names.token];
    // 6. the server's channels, with this bot's token
    let all;
    try {
        all = await api.guildChannels(server);
        if (!Array.isArray(all))
            throw new Error("bad list");
    }
    catch (e) {
        const status = e instanceof DiscordApiError ? " (HTTP " + e.status + ")" : "";
        return stop("the bot could not read that server's channel list" + status);
    }
    const inServer = all.filter((c) => c.guild_id === undefined || c.guild_id === server);
    const textLike = inServer.filter(isTextLike);
    const categories = new Map(inServer.filter((c) => c.type === 4).map((c) => [c.id, cleanName(c.name)]));
    // Channels this bot can see: the guild list, minus channels where GET /channels/{id} is refused (403).
    const visible = [];
    const seen = new Map();
    async function canSee(id) {
        if (seen.has(id))
            return seen.get(id);
        try {
            await api.channel(id);
            seen.set(id, true);
            return true;
        }
        catch (e) {
            if (e instanceof DiscordApiError && (e.status === 403 || e.status === 404)) {
                seen.set(id, false);
                return false;
            }
            return null; // network or other error
        }
    }
    for (const c of textLike) {
        const v = await canSee(c.id);
        if (v === null)
            return stop("the bot could not read that server's channel list");
        if (v)
            visible.push(c);
    }
    const resolved = [];
    for (const entry of entries) {
        if (/^\d+$/.test(entry) && /^\d{17,20}$/.test(entry)) {
            // 5. channel ID
            const c = inServer.find((x) => x.id === entry);
            if (!c)
                return stop("channel ID " + entry + " is not a channel in server " + server + " that this bot can see");
            if (!isTextLike(c))
                return stop("channel ID " + entry + " is not a text or announcement channel");
            const v = await canSee(c.id);
            if (v === null)
                return stop("the bot could not read that server's channel list");
            if (!v)
                return stop("channel ID " + entry + " is not a channel in server " + server + " that this bot can see");
            resolved.push({ name: cleanName(c.name), id: c.id });
            continue;
        }
        // 6-9. channel name, case-insensitive, among visible text and announcement channels
        const want = entry.toLowerCase();
        const matches = visible.filter((c) => (c.name ?? "").toLowerCase() === want);
        if (matches.length === 1) {
            const c = matches[0];
            resolved.push({ name: cleanName(c.name), id: c.id });
        }
        else if (matches.length === 0) {
            const list = visible.map((c) => "#" + cleanName(c.name));
            return stop('no text or announcement channel named "' + cleanName(entry) + '" that this bot can see in server ' + server, ["Text and announcement channels this bot can see:", ...(list.length ? list.map((n) => "  " + n) : ["  (none)"])]);
        }
        else {
            return stop('more than one channel is named "' + cleanName(entry) + '"; use the channel ID instead', matches.map((c) => "  " + cleanName(c.name) + "  ID " + c.id + (c.parent_id && categories.has(c.parent_id) ? "  category " + categories.get(c.parent_id) : "")));
        }
    }
    // 11. duplicates stored once
    const ids = [];
    for (const r of resolved)
        if (!ids.includes(r.id))
            ids.push(r.id);
    // 12-13. write
    try {
        const dir = instancesDir();
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory())
            return stop("settings folder is not a plain directory");
        if (existsSync(target) && !args.replace)
            return stop("settings file " + target + " already exists; add --replace to rewrite it");
        if (existsSync(target) && lstatSync(target).isSymbolicLink())
            return stop("settings file is a symbolic link");
        const tmp = join(dir, "." + bot + ".json.tmp-" + process.pid);
        writeFileSync(tmp, JSON.stringify({ bot, guild_id: server, channel_ids: ids }, null, 2) + "\n", { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, target);
    }
    catch (e) {
        return stop("could not write the settings file: " + e.message);
    }
    // 14. report
    // The token was removed from this process's environment after it was read; report what was there at start.
    const setOrMissing = (n) => ((n === names.token ? tokenSet : Boolean(process.env[n]?.trim())) ? "set" : "missing");
    const lines = [
        "discord-bridge setup saved " + target,
        "bot: " + bot,
        "server: " + server,
        "channels:",
    ];
    for (const id of ids) {
        const r = resolved.find((x) => x.id === id);
        lines.push("  " + r.name + "  " + r.id);
    }
    lines.push("secrets this bot needs (saved by the owner in the vault):");
    for (const n of [names.token, names.url, names.secret])
        lines.push("  " + n + ": " + setOrMissing(n));
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
}
