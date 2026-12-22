// Where a message lives: bound channel, thread of a bound channel, or excluded (forum/media post, other).
import { ChannelType, DiscordApiError } from "./discord-api.js";
export function isThreadType(t) {
    return t === ChannelType.PublicThread || t === ChannelType.PrivateThread || t === ChannelType.AnnouncementThread;
}
export async function locate(api, channelId, selfId) {
    let ch;
    try {
        ch = await api.channel(channelId);
    }
    catch (e) {
        if (e instanceof DiscordApiError && (e.status === 403 || e.status === 404)) {
            return { kind: "other", reason: "thread-not-readable" };
        }
        throw e;
    }
    if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
        return { kind: "channel", channelId: ch.id, guildId: ch.guild_id };
    }
    if (isThreadType(ch.type)) {
        const parentId = ch.parent_id ?? null;
        if (parentId) {
            let parent = null;
            try {
                parent = await api.channel(parentId);
            }
            catch (e) {
                if (!(e instanceof DiscordApiError))
                    throw e;
            }
            if (parent && (parent.type === ChannelType.GuildForum || parent.type === ChannelType.GuildMedia)) {
                return { kind: "forum-post", threadId: ch.id };
            }
        }
        let readable = true;
        if (ch.type === ChannelType.PrivateThread) {
            readable = selfId ? await api.threadMemberMe(ch.id) : false;
        }
        return {
            kind: "thread",
            threadId: ch.id,
            parentId,
            guildId: ch.guild_id,
            archived: Boolean(ch.thread_metadata?.archived),
            locked: Boolean(ch.thread_metadata?.locked),
            readable,
        };
    }
    return { kind: "other", reason: "unsupported-channel-type" };
}
