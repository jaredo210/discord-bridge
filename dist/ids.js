// Adapted from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT), src/ids.ts.
export const snowflakePattern = /^\d{17,20}$/;
export function isSnowflake(value) {
    return typeof value === "string" && snowflakePattern.test(value);
}
export function assertSnowflake(value, label) {
    if (!isSnowflake(value)) {
        throw new Error(`${label} must be a Discord snowflake (17-20 digits)`);
    }
    return value;
}
// Splits on ",", trims, skips empty parts, checks snowflakes, removes duplicates (upstream behavior).
export function parseSnowflakeList(raw, label) {
    if (!raw)
        return [];
    const ids = new Set();
    for (const part of raw.split(",")) {
        const id = part.trim();
        if (!id)
            continue;
        ids.add(assertSnowflake(id, label));
    }
    return [...ids];
}
const discordEpoch = 1420070400000;
export function snowflakeTimeMs(id) {
    return Number(BigInt(id) >> 22n) + discordEpoch;
}
