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
};

// GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
const intents = (1 << 0) | (1 << 9) | (1 << 15);

export class GatewayClient {
  private api: DiscordApi;
  private token: string;
  private h: GwHandlers;
  private ws: WebSocket | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private hbTimer: NodeJS.Timeout | null = null;
  private acked = true;
  private stopped = false;
  private backoff = 1000;

  constructor(api: DiscordApi, token: string, h: GwHandlers) {
    this.api = api;
    this.token = token;
    this.h = h;
  }

  async start(): Promise<void> {
    await this.connect(false);
  }

  stop(): void {
    this.stopped = true;
    if (this.hbTimer) clearInterval(this.hbTimer);
    try { this.ws?.close(1000); } catch { /* ignore */ }
  }

  private debug(t: string): void { this.h.onDebug?.(t); }

  private async connect(resume: boolean): Promise<void> {
    if (this.stopped) return;
    let url: string;
    if (resume && this.resumeUrl) url = this.resumeUrl;
    else {
      const info = await this.api.request<{ url: string }>("GET", "/gateway/bot");
      url = info.url;
    }
    const full = `${url.replace(/\/$/, "")}/?v=10&encoding=json`;
    const ws = new WebSocket(full);
    this.ws = ws;
    let helloTimer: NodeJS.Timeout | null = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } }, 60_000);

    ws.on("message", (raw) => {
      let p: { op: number; d?: unknown; s?: number | null; t?: string | null };
      try { p = JSON.parse(raw.toString()); } catch { return; }
      if (typeof p.s === "number") this.seq = p.s;
      switch (p.op) {
        case 10: {
          if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
          const interval = (p.d as { heartbeat_interval: number }).heartbeat_interval;
          this.startHeartbeat(ws, interval);
          if (resume && this.sessionId) {
            this.send(ws, { op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
          } else {
            this.send(ws, { op: 2, d: { token: this.token, intents, properties: { os: process.platform, browser: "discord-bridge", device: "discord-bridge" } } });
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
          if (!canResume) { this.sessionId = null; this.seq = null; }
          setTimeout(() => this.reconnect(ws, canResume), 1000 + Math.floor(Math.random() * 4000));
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
      if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
      if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
      if (this.stopped || this.ws !== ws) return;
      const noResume = [4004, 4010, 4011, 4012, 4013, 4014].includes(code);
      if (code === 4004) {
        this.debug("gateway authentication failed");
        this.stopped = true;
        process.exitCode = 1;
        return;
      }
      if (noResume) { this.sessionId = null; this.seq = null; }
      this.debug(`gateway closed ${code}`);
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 30_000);
      setTimeout(() => { void this.connect(Boolean(this.sessionId)).catch(() => this.retryLater()); }, wait);
    });
    ws.on("error", () => { /* close handler reconnects */ });
  }

  private retryLater(): void {
    if (this.stopped) return;
    setTimeout(() => { void this.connect(Boolean(this.sessionId)).catch(() => this.retryLater()); }, this.backoff);
  }

  private reconnect(ws: WebSocket, resume: boolean): void {
    try { ws.close(4000); } catch { /* ignore */ }
    if (!resume) { this.sessionId = null; }
  }

  private dispatch(t: string, d: unknown): void {
    if (t === "READY") {
      const r = d as { session_id: string; resume_gateway_url?: string; user: { id: string } };
      this.sessionId = r.session_id;
      this.resumeUrl = r.resume_gateway_url ?? null;
      this.backoff = 1000;
      this.h.onReady(r.user.id);
    } else if (t === "RESUMED") {
      this.backoff = 1000;
    } else if (t === "MESSAGE_CREATE") {
      this.h.onMessageCreate(d as GatewayMessage);
    }
  }

  private startHeartbeat(ws: WebSocket, interval: number): void {
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.acked = true;
    this.hbTimer = setInterval(() => {
      if (!this.acked) {
        this.debug("heartbeat not acked; reconnecting");
        try { ws.terminate(); } catch { /* ignore */ }
        return;
      }
      this.acked = false;
      this.send(ws, { op: 1, d: this.seq });
    }, interval);
    setTimeout(() => {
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
