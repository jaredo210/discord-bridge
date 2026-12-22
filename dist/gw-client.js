// Minimal Discord Gateway (v10, JSON) client using the ws package that discord.js ships.
// Why not discord.js Client: discord.js always calls GET https://discord.com/api/v10/gateway/bot through its own REST
// client before connecting, which cannot be pointed at a mock. This client asks our own REST client for /gateway/bot,
// so tests never touch real Discord. Handles HELLO, IDENTIFY, heartbeats, RESUME, reconnect and invalid session.
import WebSocket from "ws";
// GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
const intents = (1 << 0) | (1 << 9) | (1 << 15);
export class GatewayClient {
    api;
    token;
    h;
    ws = null;
    seq = null;
    sessionId = null;
    resumeUrl = null;
    hbTimer = null;
    acked = true;
    stopped = false;
    backoff = 1000;
    constructor(api, token, h) {
        this.api = api;
        this.token = token;
        this.h = h;
    }
    async start() {
        await this.connect(false);
    }
    stop() {
        this.stopped = true;
        if (this.hbTimer)
            clearInterval(this.hbTimer);
        try {
            this.ws?.close(1000);
        }
        catch { /* ignore */ }
    }
    debug(t) { this.h.onDebug?.(t); }
    async connect(resume) {
        if (this.stopped)
            return;
        let url;
        if (resume && this.resumeUrl)
            url = this.resumeUrl;
        else {
            const info = await this.api.request("GET", "/gateway/bot");
            url = info.url;
        }
        const full = `${url.replace(/\/$/, "")}/?v=10&encoding=json`;
        const ws = new WebSocket(full);
        this.ws = ws;
        let helloTimer = setTimeout(() => { try {
            ws.terminate();
        }
        catch { /* ignore */ } }, 60_000);
        ws.on("message", (raw) => {
            let p;
            try {
                p = JSON.parse(raw.toString());
            }
            catch {
                return;
            }
            if (typeof p.s === "number")
                this.seq = p.s;
            switch (p.op) {
                case 10: {
                    if (helloTimer) {
                        clearTimeout(helloTimer);
                        helloTimer = null;
                    }
                    const interval = p.d.heartbeat_interval;
                    this.startHeartbeat(ws, interval);
                    if (resume && this.sessionId) {
                        this.send(ws, { op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
                    }
                    else {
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
                    if (!canResume) {
                        this.sessionId = null;
                        this.seq = null;
                    }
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
            if (helloTimer) {
                clearTimeout(helloTimer);
                helloTimer = null;
            }
            if (this.hbTimer) {
                clearInterval(this.hbTimer);
                this.hbTimer = null;
            }
            if (this.stopped || this.ws !== ws)
                return;
            const noResume = [4004, 4010, 4011, 4012, 4013, 4014].includes(code);
            if (code === 4004) {
                this.debug("gateway authentication failed");
                this.stopped = true;
                process.exitCode = 1;
                return;
            }
            if (noResume) {
                this.sessionId = null;
                this.seq = null;
            }
            this.debug(`gateway closed ${code}`);
            const wait = this.backoff;
            this.backoff = Math.min(this.backoff * 2, 30_000);
            setTimeout(() => { void this.connect(Boolean(this.sessionId)).catch(() => this.retryLater()); }, wait);
        });
        ws.on("error", () => { });
    }
    retryLater() {
        if (this.stopped)
            return;
        setTimeout(() => { void this.connect(Boolean(this.sessionId)).catch(() => this.retryLater()); }, this.backoff);
    }
    reconnect(ws, resume) {
        try {
            ws.close(4000);
        }
        catch { /* ignore */ }
        if (!resume) {
            this.sessionId = null;
        }
    }
    dispatch(t, d) {
        if (t === "READY") {
            const r = d;
            this.sessionId = r.session_id;
            this.resumeUrl = r.resume_gateway_url ?? null;
            this.backoff = 1000;
            this.h.onReady(r.user.id);
        }
        else if (t === "RESUMED") {
            this.backoff = 1000;
        }
        else if (t === "MESSAGE_CREATE") {
            this.h.onMessageCreate(d);
        }
    }
    startHeartbeat(ws, interval) {
        if (this.hbTimer)
            clearInterval(this.hbTimer);
        this.acked = true;
        this.hbTimer = setInterval(() => {
            if (!this.acked) {
                this.debug("heartbeat not acked; reconnecting");
                try {
                    ws.terminate();
                }
                catch { /* ignore */ }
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
    send(ws, payload) {
        if (ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify(payload));
    }
}
