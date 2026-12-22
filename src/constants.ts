// discord-bridge constants. Adapted in part from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT).
export const discordChunkLimit = 1900;
export const recentHistoryLimit = 15;
export const maxHistoryLineChars = 400;
export const webhookTimeoutMs = 15_000;
export const webhookMaxRetries = 2; // at most 2 retries with backoff
export const webhookRetryBackoffMs = [1_000, 3_000];

// Human limits (upstream defaults kept): 15 wakes per channel and 6 per user, per 3 minutes.
export const humanRateWindowMs = 3 * 60 * 1000;
export const humanRatePerUser = 6;
export const humanRatePerChannel = 15;

// Bot-to-bot limits (spec): at most 4 bot-to-bot replies in a rolling 5 minutes, at most 8 in one discussion.
export const bot2botWindowMs = 5 * 60 * 1000;
export const bot2botMaxPerWindow = 4;
export const bot2botMaxPerDiscussion = 8;
export const bot2botPendingTimeoutMs = 10 * 60 * 1000;

export const replyMaxAgeMs = 24 * 60 * 60 * 1000;
export const dedupeSize = 500;
export const logRetentionDays = 14;
export const supervisorRestartDelayMs = 2_000;
export const maxReplyTextBytes = 64 * 1024;

// Revision 2 send: at most 6 send calls per listed channel (including its threads) per rolling 3 minutes.
export const sendRateWindowMs = 3 * 60 * 1000;
export const sendRateMaxPerWindow = 6;
export const sendMaxMentions = 5;
export const newThreadAutoArchiveMinutes = 1440;
