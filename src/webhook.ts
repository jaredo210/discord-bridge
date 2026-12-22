// Signed wake POST to a bot's routine webhook. Adapted from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT), src/webhook.ts.
// discord-bridge changes: ids-only payload, HTTPS only, loopback refused, at most 2 retries with backoff, returns status.
import { createHmac } from "node:crypto";
import https from "node:https";

import { webhookMaxRetries, webhookRetryBackoffMs, webhookTimeoutMs } from "./constants.ts";
import { pinWebhookAddress, type AddressLookup, type PinnedAddress } from "./webhook-url.ts";

export type WakePayload = {
  v: 1;
  bot: string;
  guild_id: string;
  channel_id: string;
  message_id: string;
  sent_at: string;
  thread_id?: string;
  author_kind: "human" | "named_bot";
};

export function signWebhookBody(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

export function webhookHeaders(body: string, secret: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-grok-signature": `sha256=${signWebhookBody(body, secret)}`,
    authorization: `Bearer ${secret}`,
  };
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

function postPinnedJson(url: string, pinned: PinnedAddress, headers: Record<string, string>, body: string): Promise<{ status: number }> {
  const parsed = new URL(url);
  const port = pinned.port ?? (parsed.port ? Number(parsed.port) : 443);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: "https:",
        hostname: pinned.address, // DNS pin: connect to the checked address
        servername: pinned.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: { ...headers, host: parsed.host, "content-length": String(Buffer.byteLength(body)) },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve({ status: response.statusCode ?? 0 }));
      },
    );
    req.setTimeout(webhookTimeoutMs, () => req.destroy(new Error("webhook timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

export type PostResult = { ok: boolean; status: number; attempts: number };

export async function postWake(
  url: string,
  payload: WakePayload,
  secret: string,
  deps: { lookup?: AddressLookup; sleep?: (ms: number) => Promise<void>; } = {},
): Promise<PostResult> {
  const body = JSON.stringify(payload);
  const headers = webhookHeaders(body, secret);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let status = 0;
  for (let attempt = 1; attempt <= 1 + webhookMaxRetries; attempt += 1) {
    try {
      const pinned = await pinWebhookAddress(url, deps.lookup);
      const res = await postPinnedJson(url, pinned, headers, body);
      status = res.status;
      // Redirects are never followed; a 3xx counts as failure.
      if (status >= 200 && status < 300) return { ok: true, status, attempts: attempt };
      if (status >= 300 && status < 500 && status !== 429) return { ok: false, status, attempts: attempt };
    } catch {
      status = 0;
    }
    if (attempt <= webhookMaxRetries) await sleep(webhookRetryBackoffMs[attempt - 1] ?? 3_000);
  }
  return { ok: false, status, attempts: 1 + webhookMaxRetries };
}

export type { LookupCb };
