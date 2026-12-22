// Runtime state shared by the gateway and the CLI: bot-to-bot limit state and the reply ledger.
// Files are 0600 and hold ids and times only. Updates are serialized with a lock file.
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bot2botMaxPerDiscussion, bot2botMaxPerWindow, bot2botPendingTimeoutMs, bot2botWindowMs, sendRateMaxPerWindow, sendRateWindowMs } from "./constants.ts";

export type Pending = { message_id: string; at: number };
export type ChannelState = {
  discussion: number; // bot-to-bot replies counted in the current discussion
  stopped: boolean;
  replies: number[]; // times of bot-to-bot replies (rolling window)
  pending: Pending[]; // named-bot wakes waiting for a reply or timeout
  named_wakes: string[]; // triggering message ids of named-bot wakes (so a late reply still counts)
};
export type Bot2BotState = { v: 1; channels: Record<string, ChannelState> };

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock<T>(runtimeDir: string, fn: () => T): T {
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const lock = join(runtimeDir, "state.lock");
  let fd = -1;
  for (let i = 0; i < 200; i += 1) {
    try {
      fd = openSync(lock, "wx", 0o600);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) unlinkSync(lock);
      } catch { /* gone */ }
      sleepSync(25);
    }
  }
  if (fd < 0) throw new Error("could not lock runtime state");
  try {
    return fn();
  } finally {
    closeSync(fd);
    try { unlinkSync(lock); } catch { /* ignore */ }
  }
}

function statePath(runtimeDir: string): string {
  return join(runtimeDir, "bot2bot-state.json");
}

export function loadState(runtimeDir: string): Bot2BotState {
  try {
    const parsed = JSON.parse(readFileSync(statePath(runtimeDir), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.channels) return parsed as Bot2BotState;
  } catch { /* fresh */ }
  return { v: 1, channels: {} };
}

export function saveState(runtimeDir: string, state: Bot2BotState): void {
  const p = statePath(runtimeDir);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
}

function chan(state: Bot2BotState, parent: string): ChannelState {
  let c = state.channels[parent];
  if (!c) {
    c = { discussion: 0, stopped: false, replies: [], pending: [], named_wakes: [] };
    state.channels[parent] = c;
  }
  return c;
}

function prune(c: ChannelState, now: number): void {
  c.replies = c.replies.filter((t) => now - t <= bot2botWindowMs + 60 * 60 * 1000); // keep a little history
  c.pending = c.pending.filter((p) => now - p.at < bot2botPendingTimeoutMs);
  if (c.named_wakes.length > 1000) c.named_wakes = c.named_wakes.slice(-1000);
}

function inWindow(c: ChannelState, now: number): number {
  // "more than 5 minutes old" frees the slot; exactly 5 minutes still counts.
  return c.replies.filter((t) => now - t <= bot2botWindowMs).length;
}

export type NamedCheck = { allow: true } | { allow: false; reason: "bot2bot-rate" | "bot2bot-discussion-stopped" };

// Called by the gateway for a named-bot mention that passed rules 1-5 and dedupe.
export function checkAndReserveNamedWake(runtimeDir: string, parent: string, messageId: string, now: number): NamedCheck {
  return withLock(runtimeDir, () => {
    const state = loadState(runtimeDir);
    const c = chan(state, parent);
    prune(c, now);
    let result: NamedCheck;
    if (c.stopped || c.discussion + c.pending.length >= bot2botMaxPerDiscussion) {
      result = { allow: false, reason: "bot2bot-discussion-stopped" };
    } else if (inWindow(c, now) + c.pending.length >= bot2botMaxPerWindow) {
      result = { allow: false, reason: "bot2bot-rate" };
    } else {
      c.pending.push({ message_id: messageId, at: now });
      c.named_wakes.push(messageId);
      result = { allow: true };
    }
    saveState(runtimeDir, state);
    return result;
  });
}

// Called by the gateway when a person (human, non-bot, non-webhook) @mentions our bot in the bound channel or its threads.
export function resetDiscussion(runtimeDir: string, parent: string, now: number): void {
  withLock(runtimeDir, () => {
    const state = loadState(runtimeDir);
    const c = chan(state, parent);
    prune(c, now);
    c.discussion = 0;
    c.stopped = false;
    // rolling 5-minute replies are NOT cleared; pending named wakes are kept (they are still in flight).
    saveState(runtimeDir, state);
  });
}

export function wasNamedWake(runtimeDir: string, messageId: string): boolean {
  const state = loadState(runtimeDir);
  return Object.values(state.channels).some((c) => c.named_wakes.includes(messageId));
}

// Called by the CLI after a successful reply to a named-bot wake. Returns false if this message was already counted.
export function recordBot2BotReply(runtimeDir: string, parent: string, messageId: string, now: number): void {
  withLock(runtimeDir, () => {
    const state = loadState(runtimeDir);
    const c = chan(state, parent);
    prune(c, now);
    c.pending = c.pending.filter((p) => p.message_id !== messageId);
    c.named_wakes = c.named_wakes.filter((m) => m !== messageId);
    c.replies.push(now);
    c.discussion += 1;
    if (c.discussion >= bot2botMaxPerDiscussion) c.stopped = true;
    saveState(runtimeDir, state);
  });
}

// Ledger: one reply per triggering message.
export type LedgerEntry = { message_id: string; bot: string; channel_id: string; thread_id: string | null; reply_ids: string[]; time: string; status: "pending" | "done" };

function ledgerPath(runtimeDir: string): string {
  return join(runtimeDir, "replied.jsonl");
}

export function ledgerEntries(runtimeDir: string, messageId: string): LedgerEntry[] {
  if (!existsSync(ledgerPath(runtimeDir))) return [];
  const out: LedgerEntry[] = [];
  for (const line of readFileSync(ledgerPath(runtimeDir), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as LedgerEntry;
      if (e.message_id === messageId) out.push(e);
    } catch { /* skip */ }
  }
  return out;
}

function appendLedger(runtimeDir: string, e: LedgerEntry): void {
  const p = ledgerPath(runtimeDir);
  const isNew = !existsSync(p);
  appendFileSync(p, JSON.stringify(e) + "\n", { mode: 0o600 });
  if (isNew) chmodSync(p, 0o600);
}

// Reserves the triggering message. Returns false if it is already reserved or answered.
export function reserveReply(runtimeDir: string, e: Omit<LedgerEntry, "status" | "reply_ids" | "time">, now: Date): boolean {
  return withLock(runtimeDir, () => {
    if (ledgerEntries(runtimeDir, e.message_id).length > 0) return false;
    appendLedger(runtimeDir, { ...e, reply_ids: [], time: now.toISOString(), status: "pending" });
    return true;
  });
}

export function finishReply(runtimeDir: string, e: Omit<LedgerEntry, "status" | "time">, now: Date): void {
  withLock(runtimeDir, () => appendLedger(runtimeDir, { ...e, time: now.toISOString(), status: "done" }));
}

// Releases a reservation when nothing was posted (post failed before any chunk).
export function releaseReply(runtimeDir: string, messageId: string): void {
  withLock(runtimeDir, () => {
    const p = ledgerPath(runtimeDir);
    if (!existsSync(p)) return;
    const keep = readFileSync(p, "utf8").split("\n").filter((line) => {
      if (!line.trim()) return false;
      try { return (JSON.parse(line) as LedgerEntry).message_id !== messageId; } catch { return true; }
    });
    writeFileSync(p, keep.length ? keep.join("\n") + "\n" : "", { mode: 0o600 });
    chmodSync(p, 0o600);
  });
}

// ---- Revision 2: send rate limit and send reservations against the bot-to-bot limits ----

export type SendRateState = { v: 1; channels: Record<string, number[]> };

function sendRatePath(runtimeDir: string): string {
  return join(runtimeDir, "send-rate.json");
}

function loadSendRate(runtimeDir: string): SendRateState {
  try {
    const parsed = JSON.parse(readFileSync(sendRatePath(runtimeDir), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.channels) return parsed as SendRateState;
  } catch { /* fresh */ }
  return { v: 1, channels: {} };
}

function saveSendRate(runtimeDir: string, state: SendRateState): void {
  const p = sendRatePath(runtimeDir);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
}

export type SendReservation = { id: string; at: number; parent: string; bot2bot: boolean };
export type SendReserveResult = { ok: true; reservation: SendReservation } | { ok: false; reason: "send-rate" | "bot2bot-rate" | "bot2bot-discussion-stopped" };

let sendCounter = 0;

// Checks the per-channel send limit (6 per rolling 3 minutes) and, when the send mentions a listed bot, the
// bot-to-bot limits (4 per rolling 5 minutes and 8 per discussion, shared with replies). On success it records
// the send right away, before anything is posted, so two sends at once cannot both pass.
export function reserveSend(runtimeDir: string, parent: string, bot2bot: boolean, now: number): SendReserveResult {
  return withLock(runtimeDir, () => {
    const rates = loadSendRate(runtimeDir);
    const times = (rates.channels[parent] ?? []).filter((t) => now - t <= sendRateWindowMs + 60 * 60 * 1000);
    if (times.filter((t) => now - t <= sendRateWindowMs).length >= sendRateMaxPerWindow) {
      rates.channels[parent] = times;
      saveSendRate(runtimeDir, rates);
      return { ok: false, reason: "send-rate" } as SendReserveResult;
    }
    const state = loadState(runtimeDir);
    const c = chan(state, parent);
    prune(c, now);
    if (bot2bot) {
      if (c.stopped || c.discussion + c.pending.length >= bot2botMaxPerDiscussion) return { ok: false, reason: "bot2bot-discussion-stopped" } as SendReserveResult;
      if (inWindow(c, now) + c.pending.length >= bot2botMaxPerWindow) return { ok: false, reason: "bot2bot-rate" } as SendReserveResult;
    }
    sendCounter = (sendCounter + 1) % 100000;
    const id = "send-" + now + "-" + process.pid + "-" + sendCounter;
    times.push(now);
    rates.channels[parent] = times;
    saveSendRate(runtimeDir, rates);
    if (bot2bot) {
      c.pending.push({ message_id: id, at: now });
      saveState(runtimeDir, state);
    }
    return { ok: true, reservation: { id, at: now, parent, bot2bot } } as SendReserveResult;
  });
}

// After a send that mentioned a listed bot posted at least one message: count it as a bot-to-bot exchange.
export function commitSend(runtimeDir: string, r: SendReservation, now: number): void {
  if (!r.bot2bot) return;
  withLock(runtimeDir, () => {
    const state = loadState(runtimeDir);
    const c = chan(state, r.parent);
    prune(c, now);
    c.pending = c.pending.filter((p) => p.message_id !== r.id);
    c.replies.push(r.at);
    c.discussion += 1;
    if (c.discussion >= bot2botMaxPerDiscussion) c.stopped = true;
    saveState(runtimeDir, state);
  });
}

// When nothing was posted: give back the send slot and the bot-to-bot reservation.
export function releaseSend(runtimeDir: string, r: SendReservation): void {
  withLock(runtimeDir, () => {
    const rates = loadSendRate(runtimeDir);
    const times = rates.channels[r.parent] ?? [];
    const i = times.lastIndexOf(r.at);
    if (i >= 0) times.splice(i, 1);
    rates.channels[r.parent] = times;
    saveSendRate(runtimeDir, rates);
    if (r.bot2bot) {
      const state = loadState(runtimeDir);
      const c = chan(state, r.parent);
      c.pending = c.pending.filter((p) => p.message_id !== r.id);
      saveState(runtimeDir, state);
    }
  });
}
