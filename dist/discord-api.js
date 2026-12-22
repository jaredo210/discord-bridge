// Minimal Discord REST client (Node https/http). discord.js is used for the gateway connection only.
import http from "node:http";
import https from "node:https";
export const ChannelType = {
    GuildText: 0,
    GuildAnnouncement: 5,
    AnnouncementThread: 10,
    PublicThread: 11,
    PrivateThread: 12,
    GuildForum: 15,
    GuildMedia: 16,
};
export class DiscordApiError extends Error {
    status;
    code;
    constructor(status, code) {
        super(`Discord REST error ${status}`);
        this.status = status;
        this.code = code;
    }
}
// Discord REST base. Fixed; there is no override.
export const DISCORD_API_BASE = "https://discord.com/api/v10";
export function apiBase() {
    return DISCORD_API_BASE;
}
export class DiscordApi {
    base;
    token;
    constructor(token, base) {
        this.token = token;
        this.base = base;
    }
    request(method, path, body) {
        const url = new URL(this.base + path);
        const isHttps = url.protocol === "https:";
        const data = body === undefined ? undefined : JSON.stringify(body);
        const headers = {
            authorization: `Bot ${this.token}`,
            "user-agent": "DiscordBot (discord-bridge, 1.0.0)",
        };
        if (data !== undefined) {
            headers["content-type"] = "application/json";
            headers["content-length"] = String(Buffer.byteLength(data));
        }
        const client = isHttps ? https : http;
        return new Promise((resolve, reject) => {
            const attempt = (n) => {
                const req = client.request({ protocol: url.protocol, hostname: url.hostname, port: url.port || (isHttps ? 443 : 80), path: url.pathname + url.search, method, headers }, (res) => {
                    const chunks = [];
                    res.on("data", (c) => chunks.push(c));
                    res.on("end", () => {
                        const status = res.statusCode ?? 0;
                        const text = Buffer.concat(chunks).toString("utf8");
                        if (status === 429 && n < 3) {
                            let wait = 1000;
                            try {
                                wait = Math.min(10_000, Math.ceil(Number(JSON.parse(text).retry_after) * 1000) || 1000);
                            }
                            catch { /* default */ }
                            setTimeout(() => attempt(n + 1), wait);
                            return;
                        }
                        if (status >= 200 && status < 300) {
                            try {
                                resolve((text ? JSON.parse(text) : {}));
                            }
                            catch {
                                reject(new Error("bad JSON from Discord"));
                            }
                            return;
                        }
                        let code;
                        try {
                            code = JSON.parse(text).code;
                        }
                        catch { /* none */ }
                        reject(new DiscordApiError(status, code));
                    });
                });
                req.setTimeout(20_000, () => req.destroy(new Error("Discord REST timeout")));
                req.on("error", reject);
                if (data !== undefined)
                    req.write(data);
                req.end();
            };
            attempt(0);
        });
    }
    guildChannels(guildId) { return this.request("GET", `/guilds/${guildId}/channels`); }
    me() { return this.request("GET", "/users/@me"); }
    channel(id) { return this.request("GET", `/channels/${id}`); }
    message(channelId, messageId) { return this.request("GET", `/channels/${channelId}/messages/${messageId}`); }
    messages(channelId, q) {
        const p = new URLSearchParams();
        if (q.limit)
            p.set("limit", String(q.limit));
        if (q.before)
            p.set("before", q.before);
        return this.request("GET", `/channels/${channelId}/messages?${p.toString()}`);
    }
    async threadMemberMe(threadId) {
        try {
            await this.request("GET", `/channels/${threadId}/thread-members/@me`);
            return true;
        }
        catch (e) {
            if (e instanceof DiscordApiError && (e.status === 404 || e.status === 403))
                return false;
            throw e;
        }
    }
    postMessage(channelId, body) {
        return this.request("POST", `/channels/${channelId}/messages`, body);
    }
    // Revision 2 send: guild membership check for --mention.
    guildMember(guildId, userId) {
        return this.request("GET", `/guilds/${guildId}/members/${userId}`);
    }
    // Revision 2 send: standalone public thread in a text channel (no starter message).
    createThread(channelId, body) {
        return this.request("POST", `/channels/${channelId}/threads`, body);
    }
}
