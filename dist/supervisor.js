#!/usr/bin/env node
// discord-bridge-supervisor: start / stop / restart / status of exactly one gateway.
// Adapted from NinjaProtocol/grokbot-discord-plugin @ ea80396 (MIT), src/supervisor.ts (lock and pidfile idea).
// The worker gets an explicit environment with only the allowed names, which since spec revision 6
// include exactly the secret variable names this mode needs and no other vault secrets.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { botNameProblem, loadConfig } from "./config.js";
import { supervisorRestartDelayMs } from "./constants.js";
import { Logger } from "./log.js";
import { ensureRuntimeDir, scrubSecretEnv } from "./secrets.js";
import { workerSecretNames } from "./config.js";
const allowedEnv = [
    "PATH", "HOME", "TZ", "LANG", "NODE_EXTRA_CA_CERTS",
    "DISCORD_GUILD_ID", "DISCORD_CHANNEL_IDS", "DISCORD_CHANNEL_ID",
    "DISCORD_BRIDGE_BOT", // names the bot (not a secret)
];
// Snapshot of the environment taken at process start, before secrets are removed from process.env.
const startEnv = { ...process.env };
export function workerEnv(env = startEnv) {
    const out = {};
    for (const k of [...allowedEnv, ...workerSecretNames(env)])
        if (env[k] !== undefined)
            out[k] = env[k];
    return out;
}
function alive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === "EPERM";
    }
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function readPid(p) {
    try {
        return Number(readFileSync(p, "utf8").trim());
    }
    catch {
        return 0;
    }
}
// Each bot (a valid DISCORD_BRIDGE_BOT) uses its own folder ~/.discord-bridge/<bot>/runtime/.
// Without a valid name the command is refused before any state folder is touched.
function botName() {
    const name = (startEnv.DISCORD_BRIDGE_BOT ?? "").trim();
    const problem = botNameProblem(startEnv.DISCORD_BRIDGE_BOT === undefined ? undefined : name);
    if (problem) {
        process.stderr.write("discord-bridge-supervisor refused: DISCORD_BRIDGE_BOT: " + problem + "\n");
        process.exit(2);
    }
    return name;
}
function runtime() {
    return ensureRuntimeDir(botName());
}
// Validates configuration before touching the state folder, so a refused start writes nothing.
function validateOrRefuse() {
    try {
        loadConfig({ needWebhooks: true, env: startEnv });
    }
    catch (e) {
        process.stderr.write("discord-bridge-supervisor refused: " + e.message + "\n");
        process.exit(2);
    }
}
function start() {
    validateOrRefuse();
    const r = runtime();
    const cfg = loadConfig({ needWebhooks: true, env: startEnv });
    scrubSecretEnv(cfg.secretEnvNames);
    const pidfile = join(r, "supervisor.pid");
    const lock = join(r, "supervisor.lock");
    let fd = -1;
    for (let i = 0; i < 40 && fd < 0; i += 1) {
        try {
            fd = openSync(lock, "wx", 0o600);
        }
        catch {
            sleepSync(50);
        }
    }
    if (fd < 0)
        throw new Error("supervisor lock busy");
    try {
        const existing = readPid(pidfile);
        if (existing && alive(existing)) {
            process.stdout.write(JSON.stringify({ running: true, action: "already-running", supervisorPid: existing }) + "\n");
            return;
        }
        const here = dirname(fileURLToPath(import.meta.url));
        const child = spawn(process.execPath, [join(here, "supervisor.js"), "run"], {
            detached: true, stdio: "ignore", env: workerEnv(),
        });
        child.unref();
        writeFileSync(pidfile, String(child.pid), { mode: 0o600 });
        process.stdout.write(JSON.stringify({ running: true, action: "started", supervisorPid: child.pid }) + "\n");
    }
    finally {
        closeSync(fd);
        try {
            unlinkSync(lock);
        }
        catch { /* ignore */ }
    }
}
async function runLoop() {
    const r = runtime();
    scrubSecretEnv(workerSecretNames(startEnv));
    const log = new Logger(r);
    const stopFlag = join(r, "supervisor.stop");
    if (existsSync(stopFlag))
        unlinkSync(stopFlag);
    writeFileSync(join(r, "supervisor.pid"), String(process.pid), { mode: 0o600 });
    const here = dirname(fileURLToPath(import.meta.url));
    let stopping = false;
    let worker;
    const shutdown = () => {
        stopping = true;
        if (worker?.pid) {
            try {
                process.kill(worker.pid, "SIGTERM");
            }
            catch { /* gone */ }
        }
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    while (!stopping && !existsSync(stopFlag)) {
        let cfg;
        try {
            cfg = loadConfig({ needWebhooks: true, env: workerEnv() });
        }
        catch (e) {
            log.write("supervisor-config-refused", { reason: e.message.slice(0, 160) });
            break;
        }
        void cfg;
        log.write("supervisor-start-gateway", {});
        const out = openSync(join(r, "gateway-stderr.log"), "a", 0o600);
        worker = spawn(process.execPath, [join(here, "gateway.js")], { stdio: ["ignore", "ignore", out], env: workerEnv() });
        writeFileSync(join(r, "gateway.pid"), String(worker.pid), { mode: 0o600 });
        const code = await new Promise((resolve) => worker.on("exit", (c) => resolve(c)));
        closeSync(out);
        log.write("gateway-exited", { code });
        if (code === 2)
            break; // refused to start (config)
        if (stopping || existsSync(stopFlag))
            break;
        await new Promise((res) => setTimeout(res, supervisorRestartDelayMs));
    }
    try {
        unlinkSync(join(r, "supervisor.pid"));
    }
    catch { /* ignore */ }
    log.write("supervisor-exit", {});
}
function stop() {
    const r = runtime();
    const pidfile = join(r, "supervisor.pid");
    const pid = readPid(pidfile);
    writeFileSync(join(r, "supervisor.stop"), "stop\n", { mode: 0o600 });
    if (pid && alive(pid)) {
        try {
            process.kill(pid, "SIGTERM");
        }
        catch { /* gone */ }
        for (let i = 0; i < 100 && alive(pid); i += 1)
            sleepSync(50);
    }
    const gw = readPid(join(r, "gateway.pid"));
    if (gw && alive(gw)) {
        try {
            process.kill(gw, "SIGTERM");
        }
        catch { /* gone */ }
    }
    try {
        unlinkSync(pidfile);
    }
    catch { /* ignore */ }
    process.stdout.write(JSON.stringify({ running: false, action: "stopped" }) + "\n");
}
function status() {
    const r = runtime();
    const pid = readPid(join(r, "supervisor.pid"));
    const gw = readPid(join(r, "gateway.pid"));
    process.stdout.write(JSON.stringify({ running: Boolean(pid && alive(pid)), supervisorPid: pid || undefined, gatewayRunning: Boolean(gw && alive(gw)) }) + "\n");
}
const cmd = process.argv[2] ?? "status";
try {
    if (cmd === "start")
        start();
    else if (cmd === "stop")
        stop();
    else if (cmd === "restart") {
        stop();
        start();
    }
    else if (cmd === "status")
        status();
    else if (cmd === "run")
        void runLoop();
    else {
        process.stderr.write("Usage: discord-bridge-supervisor <start|stop|restart|status>\n");
        process.exit(1);
    }
}
catch (e) {
    process.stderr.write(`discord-bridge-supervisor refused: ${e.message}\n`);
    process.exit(2);
}
