// Minimal Discord Gateway (v10, JSON) client using the ws package that discord.js ships.
// Why not discord.js Client: discord.js always calls GET https://discord.com/api/v10/gateway/bot through its own REST
// client before connecting, which cannot be pointed at a mock. This client asks our own REST client for /gateway/bot,
// so tests never touch real Discord. Handles HELLO, IDENTIFY, heartbeats, RESUME, reconnect and invalid session.
import WebSocket from "ws";
import type { DiscordApi } from "./discord-api.ts";

export type GatewayMessage = {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: { id: string; username?: string; global_name?: string | null; bot?: boolean };
  content: string;
  webhook_id?: string;
  mentions?: { id: string }[];
  mention_everyone?: boolean;
  timestamp?: string;
};

export type GwHandlers = {
  onReady: (selfId: string) => void;
  onMessageCreate: (m: GatewayMessage) => void;
  onDebug?: (text: string) => void;
  onResumed?: () => void;
};

// Revision 3: optional timings, for box tests that construct GatewayClient directly.
// Production (gateway.ts) passes nothing and uses the defaults. No environment variable or file is read for these.
export type GwOptions = {
  handshakeTimeoutMs?: number;
};

// GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
const intents = (1 << 0) | (1 << 9) | (1 << 15);

// Default time allowed for HELLO, and for READY/RESUMED after IDENTIFY or RESUME.
const defaultHandshakeTimeoutMs = 15_000;

// Close codes after which Discord's session is gone: reconnect with a fresh IDENTIFY.
// 1000 (normal closure) and 1001 (going away) invalidate the session too (Revision 3).
const noResumeCodes = [1000, 1001, 4004, 4010, 4011, 4012, 4013, 4014];

export class GatewayClient {
  private api: DiscordApi;
  private token: string;
  private h: GwHandlers;
  private handshakeTimeoutMs: number;
  private ws: WebSocket | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private hbTimer: NodeJS.Timeout | null = null;
  private hbJitterTimer: NodeJS.Timeout | null = null;
  private helloTimer: NodeJS.Timeout | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private invalidSessionTimer: NodeJS.Timeout | null = null;
  private reconnectTimers = new Set<NodeJS.Timeout>();
  private acked = true;
  private stopped = false;
  private backoff = 1000;

  constructor(api: DiscordApi, token: string, h: GwHandlers, opts: GwOptions = {}) {
    this.api = api;
    this.token = token;
    this.h = h;
    const t = opts.handshakeTimeoutMs;
    this.handshakeTimeoutMs = typeof t === "number" && Number.isFinite(t) && t > 0 ? t : defaultHandshakeTimeoutMs;
  }

  async start(): Promise<void> {
    await this.connect(false);
  }

  stop(): void {
    this.stopped = true;
    this.clearSocketTimers();
    for (const t of this.reconnectTimers) clearTimeout(t);
    this.reconnectTimers.clear();
    try { this.ws?.close(1000); } catch { /* ignore */ }
  }

  private debug(t: string): void { this.h.onDebug?.(t); }

  // Heartbeat interval, first jittered heartbeat, HELLO wait, READY/RESUMED wait, and the op 9 reconnect.
  private clearSocketTimers(): void {
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.hbJitterTimer) { clearTimeout(this.hbJitterTimer); this.hbJitterTimer = null; }
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = null; }
    if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
    if (this.invalidSessionTimer) { clearTimeout(this.invalidSessionTimer); this.invalidSessionTimer = null; }
  }

  private clearSession(): void {
    this.sessionId = null;
    this.seq = null;
    this.resumeUrl = null;
  }

  // Short reason only: error code or HTTP status and a trimmed message, with the token removed.
  private shortReason(e: unknown): string {
    const err = e as { message?: unknown; code?: unknown; status?: unknown } | null;
    let s = typeof err?.message === "string" ? err.message : "unknown error";
    if (this.token) s = s.split(this.token).join("[redacted]");
    s = s.replace(/Bot\s+\S+/gi, "Bot [redacted]").replace(/\s+/g, " ").slice(0, 80);
    const tag = typeof err?.code === "string" ? err.code : typeof err?.status === "number" ? "status " + String(err.status) : "";
    return tag ? tag + ": " + s : s;
  }

  private async connect(resume: boolean): Promise<void> {
    if (this.stopped) return;
    let url: string;
    const resuming = Boolean(resume && this.sessionId && this.resumeUrl);
    if (resuming) url = this.resumeUrl as string;
    else {
      const info = await this.api.request<{ url: string }>("GET", "/gateway/bot");
      url = info.url;
    }
    if (this.stopped) return;
    const full = url.replace(/\/$/, "") + "/?v=10&encoding=json";
    const ws = new WebSocket(full);
    this.ws = ws;
    this.clearSocketTimers();
    this.helloTimer = setTimeout(() => { this.helloTimer = null; try { ws.terminate(); } catch { /* ignore */ } }, this.handshakeTimeoutMs);

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let p: { op: number; d?: unknown; s?: number | null; t?: string | null };
      try { p = JSON.parse(raw.toString()); } catch { return; }
      if (typeof p.s === "number") this.seq = p.s;
      switch (p.op) {
        case 10: {
          if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = null; }
          const interval = (p.d as { heartbeat_interval: number }).heartbeat_interval;
          this.startHeartbeat(ws, interval);
          if (resuming && this.sessionId) {
            this.send(ws, { op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
            this.startReadyTimer(ws, true);
          } else {
            this.send(ws, { op: 2, d: { token: this.token, intents, properties: { os: process.platform, browser: "discord-bridge", device: "discord-bridge" } } });
            this.startReadyTimer(ws, false);
          }
          break;
        }
        case 11:
          this.acked = true;
          break;
        case 1:
          this.send(ws, { op: 1, d: this.seq });
          break;
        case 7:
          this.reconnect(ws, true);
          break;
        case 9: {
          const canResume = Boolean(p.d);
          if (!canResume) this.clearSession();
          if (this.invalidSessionTimer) clearTimeout(this.invalidSessionTimer);
          this.invalidSessionTimer = setTimeout(() => {
            this.invalidSessionTimer = null;
            if (this.ws === ws && !this.stopped) this.reconnect(ws, canResume);
          }, 1000 + Math.floor(Math.random() * 4000));
          break;
        }
        case 0:
          this.dispatch(p.t ?? "", p.d);
          break;
        default:
          break;
      }
    });
    ws.on("close", (code) => {
      if (this.ws !== ws) {
        // An older socket closing late: nothing to do for the current connection.
        return;
      }
      this.clearSocketTimers();
      if (this.stopped) return;
      const noResume = noResumeCodes.includes(code);
      if (code === 4004) {
        this.debug("gateway authentication failed");
        this.stopped = true;
        process.exitCode = 1;
        return;
      }
      if (noResume) this.clearSession();
      this.debug("gateway closed " + String(code));
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 30_000);
      this.later(wait);
    });
    ws.on("error", () => { /* close handler reconnects */ });
  }

  private startReadyTimer(ws: WebSocket, wasResume: boolean): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (this.ws !== ws || this.stopped) return;
      this.debug("gateway handshake timeout; reconnecting (" + (wasResume ? "resume" : "identify") + ")");
      if (wasResume) this.clearSession();
      try { ws.terminate(); } catch { /* ignore */ }
    }, this.handshakeTimeoutMs);
  }

  private later(wait: number): void {
    const t = setTimeout(() => {
      this.reconnectTimers.delete(t);
      if (this.stopped) return;
      void this.connect(Boolean(this.sessionId && this.resumeUrl)).catch((e: unknown) => {
        this.debug("gateway reconnect failed: " + this.shortReason(e));
        this.retryLater();
      });
    }, wait);
    this.reconnectTimers.add(t);
  }

  private retryLater(): void {
    if (this.stopped) return;
    this.later(this.backoff);
  }

  private reconnect(ws: WebSocket, resume: boolean): void {
    if (!resume) this.clearSession();
    try { ws.close(4000); } catch { /* ignore */ }
  }

  private dispatch(t: string, d: unknown): void {
    if (t === "READY") {
      if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
      const r = d as { session_id: string; resume_gateway_url?: string; user: { id: string } };
      this.sessionId = r.session_id;
      this.resumeUrl = r.resume_gateway_url ?? null;
      this.backoff = 1000;
      this.h.onReady(r.user.id);
    } else if (t === "RESUMED") {
      if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
      this.backoff = 1000;
      this.h.onResumed?.();
    } else if (t === "MESSAGE_CREATE") {
      this.h.onMessageCreate(d as GatewayMessage);
    }
  }

  private startHeartbeat(ws: WebSocket, interval: number): void {
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.hbJitterTimer) { clearTimeout(this.hbJitterTimer); this.hbJitterTimer = null; }
    this.acked = true;
    this.hbTimer = setInterval(() => {
      if (this.ws !== ws) return;
      if (!this.acked) {
        this.debug("heartbeat not acked; reconnecting");
        try { ws.terminate(); } catch { /* ignore */ }
        return;
      }
      this.acked = false;
      this.send(ws, { op: 1, d: this.seq });
    }, interval);
    this.hbJitterTimer = setTimeout(() => {
      this.hbJitterTimer = null;
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
        this.acked = false;
        this.send(ws, { op: 1, d: this.seq });
      }
    }, Math.floor(interval * Math.random()));
  }

  private send(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }
}
