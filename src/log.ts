// JSON-lines log: time, event, ids, bot, author kind, decision, status. Never message text, names or secrets.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logRetentionDays } from "./constants.ts";

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export class Logger {
  private dir: string;
  private secrets: string[] = [];
  private toStderr: boolean;
  constructor(runtimeDir: string, opts: { toStderr?: boolean } = {}) {
    this.dir = runtimeDir;
    this.toStderr = opts.toStderr ?? false;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  addSecrets(values: (string | undefined)[]): void {
    for (const v of values) if (v && v.length >= 6) this.secrets.push(v);
  }
  private file(now: Date): string {
    return join(this.dir, `discord-bridge-${now.toISOString().slice(0, 10)}.log`);
  }
  write(event: string, fields: LogFields = {}, now: Date = new Date()): void {
    const rec: Record<string, unknown> = { time: now.toISOString(), event };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) rec[k] = v;
    let line = JSON.stringify(rec);
    for (const s of this.secrets) line = line.split(s).join("[redacted]");
    const f = this.file(now);
    const isNew = !existsSync(f);
    appendFileSync(f, line + "\n", { mode: 0o600 });
    if (isNew) chmodSync(f, 0o600);
    if (this.toStderr) process.stderr.write(line + "\n");
  }
  rotate(now: Date = new Date()): void {
    const cutoff = now.getTime() - logRetentionDays * 24 * 60 * 60 * 1000;
    for (const name of readdirSync(this.dir)) {
      if (!/^discord-bridge-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      const p = join(this.dir, name);
      try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch { /* ignore */ }
    }
  }
}
