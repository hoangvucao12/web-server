import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import { now, sampler } from "./metrics.ts";
import { httpLoad, idle } from "./workloads.ts";

const args = process.argv.slice(2);
const mode = args[1];
const smoke = args[2] === "--smoke";
if (args[0] !== "--mode" || !["idle", "keepalive", "fresh"].includes(mode ?? "") ||
    args.length !== (smoke ? 3 : 2)) {
  throw new Error("Usage: node --import tsx tests/bench/client.ts --mode idle|keepalive|fresh [--smoke]");
}

async function timeWait(port: number) {
  try {
    if (process.platform === "win32") {
      const output = await new Promise<string>((resolve, reject) =>
        execFile("netstat.exe", ["-an", "-p", "tcp"], { windowsHide: true, maxBuffer: 16 * 2 ** 20, timeout: 10000 },
          (err, text) => err ? reject(err) : resolve(text)));
      return output.split(/\r?\n/).filter(line => {
        const [, local, remote, state] = line.trim().split(/\s+/);
        const endpoint = "127.0.0.1:" + port;
        return state === "TIME_WAIT" && (local === endpoint || remote === endpoint);
      }).length;
    }
    if (process.platform === "linux") {
      const endpoint = "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
      return (await readFile("/proc/net/tcp", "utf8")).split("\n").filter(line => {
        const [, local, remote, state] = line.trim().split(/\s+/);
        return state === "06" && (local === endpoint || remote === endpoint);
      }).length;
    }
  } catch { /* Socket table can be unavailable to the current user. */ }
  return null;
}

type Sample = ReturnType<ReturnType<typeof sampler>["sample"]>;
type Ready = { type: "ready"; port: number; config: object; pid: number };
type Message = Ready | (Sample & { type: "sample"; stats: object }) |
  { type: "stopped"; stats: { connections: number; activeRequests: number } };

function log(record: object) {
  process.stdout.write(JSON.stringify(record) + "\n");
}

async function trial(level: number, run: number) {
  const key = { mode, level, run, smoke };
  const child = fork(new URL("./server.ts", import.meta.url), ["--profile", "baseline"], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Benchmark interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let closing = false;
  const exited = new Promise<number | null>(resolve => child.once("exit", code => {
    if (!closing) controller.abort(new Error("Origin exited unexpectedly, code " + code));
    resolve(code);
  }));
  const client = sampler(false);
  let interval: NodeJS.Timeout | undefined;
  const readiness = new Promise<Ready>((resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    child.once("error", reject);
    child.on("message", raw => {
      const msg = raw as Message;
      if (msg.type === "ready") resolve(msg);
      else log({ ...key, role: "server", ...msg });
    });
  });
  const readyTimer = setTimeout(() => controller.abort(new Error("Origin readiness timeout")), 15000);
  const guard = setInterval(() => {
    if (process.availableMemory && process.availableMemory() < 512 * 2 ** 20) {
      controller.abort(new Error("Less than 512 MiB available to the load generator"));
    }
  }, 1000);
  try {
    const ready = await readiness;
    clearTimeout(readyTimer);
    log({ ...key, ...ready, clientPid: process.pid, at: now() });
    const before = await timeWait(ready.port);
    const measure = (start: number, end: number) => {
      controller.signal.throwIfAborted();
      client.sample();
      child.send("measure");
      log({ ...key, type: "window", start, end, marked: now() });
      interval = setInterval(() => log({ ...key, type: "sample", role: "client", ...client.sample() }), 1000);
    };
    const data = mode === "idle"
      ? await idle(ready.port, level, smoke, measure, controller.signal)
      : await httpLoad(ready.port, level, mode === "keepalive", smoke, measure, controller.signal);
    clearInterval(interval);
    child.send("end");
    const after = await timeWait(ready.port);
    log({ ...key, type: "result", timeWaitBefore: before, timeWaitAfter: after, ...data });
    if (smoke) {
      if ("liveEnd" in data) assert.equal(data.liveEnd, level);
      else { assert.ok(data.success > 0); assert.equal(data.errors + data.timeouts, 0); }
    }
    return data;
  } finally {
    clearTimeout(readyTimer);
    clearInterval(guard);
    clearInterval(interval);
    client.close();
    closing = true;
    const kill = setTimeout(() => child.kill(), 12000);
    try {
      if (child.connected) child.send("stop");
      const code = await exited;
      if (code !== 0) throw new Error("Origin exit " + code);
    } finally {
      clearTimeout(kill);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
}

const levels = smoke ? [2] : mode === "idle" ? [100, 1000, 5000, 10000] : [1, 16, 64, 256, 512, 1024];
let previous: { rps: number; p99: number; errorRate: number } | undefined;
let plateau = 0;
for (const level of levels) {
  const trials = [];
  for (let run = 1; run <= (smoke ? 1 : 3); run++) trials.push(await trial(level, run));
  let reason: string | undefined;
  if (trials.every(r => "liveEnd" in r)) {
    if (trials.some(r => r.liveEnd < level)) reason = "idle target lost";
  } else if (trials.every(r => "rps" in r)) {
    const median = (v: number[]) => v.sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
    const rps = median(trials.map(r => r.rps));
    const p99 = median(trials.map(r => r.latencyMs[2] ?? Infinity));
    const errorRate = median(trials.map(r => (r.errors + r.timeouts) / Math.max(1, r.attempted)));
    plateau = previous && rps <= previous.rps * 1.05 && (p99 > previous.p99 || errorRate > previous.errorRate)
      ? plateau + 1 : 0;
    if (plateau >= 2) reason = "two consecutive RPS gains <=5% with rising p99 or error rate";
    if (trials.every(r => r.connectErrors >= 0.01 * r.attempted && r.connectErrors > 0)) {
      reason = "connect failures >=1% in all three replicates";
    }
    previous = { rps, p99, errorRate };
  }
  if (reason || level === levels.at(-1)) {
    log({ type: "stop", mode, level, reason: reason ?? "fixed profile ceiling", smoke });
    break;
  }
}
