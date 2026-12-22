// Where a message lives: bound channel, thread of a bound channel, or excluded (forum/media post, other).
import { ChannelType, DiscordApi, DiscordApiError, type ApiChannel } from "./discord-api.ts";

export type Location =
  | { kind: "channel"; channelId: string; guildId: string | undefined }
  | { kind: "thread"; threadId: string; parentId: string | null; guildId: string | undefined; archived: boolean; locked: boolean; readable: boolean }
  | { kind: "forum-post"; threadId: string }
  | { kind: "other"; reason: string };

export function isThreadType(t: number): boolean {
  return t === ChannelType.PublicThread || t === ChannelType.PrivateThread || t === ChannelType.AnnouncementThread;
}

export async function locate(api: DiscordApi, channelId: string, selfId: string | undefined): Promise<Location> {
  let ch: ApiChannel;
  try {
    ch = await api.channel(channelId);
  } catch (e) {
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
      let parent: ApiChannel | null = null;
      try { parent = await api.channel(parentId); } catch (e) {
        if (!(e instanceof DiscordApiError)) throw e;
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
