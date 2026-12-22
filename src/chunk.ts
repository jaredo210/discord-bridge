// Adapted from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT), src/chunk.ts.
import { discordChunkLimit } from "./constants.ts";

export function splitDiscordText(text: string, limit = discordChunkLimit): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}
