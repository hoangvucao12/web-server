import assert from "node:assert/strict";
import { Agent, get } from "node:http";
import { connect, type Socket } from "node:net";
import { createHistogram } from "node:perf_hooks";
import { now, sleep } from "./metrics.ts";

const host = "127.0.0.1";
const expected = Buffer.from("hello world.\n");
const deadlineMs = 5000;
type Window = (start: number, end: number) => void;

export async function idle(port: number, level: number, smoke: boolean, measure: Window, signal: AbortSignal) {
  const sockets = new Set<Socket>();
  const primedSockets = new Set<Socket>();
  let established = 0, primed = 0, attempted = 0, timeouts = 0, rejected = 0;
  const codes: Record<string, number> = {};
  function prime() {
    attempted++;
    const socket = connect({ host, port, noDelay: true });
    sockets.add(socket);
    let wire = "";
    socket.once("connect", () => {
      established++;
      socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: identity\r\n\r\n");
    });
    const timeout = setTimeout(() => { timeouts++; socket.destroy(); }, deadlineMs);
    socket.on("data", (bytes: Buffer) => {
      wire += bytes.toString("latin1");
      const split = wire.indexOf("\r\n\r\n");
      if (split < 0 && wire.length < 8192) return;
      const head = wire.slice(0, split);
      if (split < 0 || !head.startsWith("HTTP/1.1 200 ") || !/^Content-Length: 13$/im.test(head)) {
        if (head.startsWith("HTTP/1.1 503 ")) rejected++;
        socket.destroy();
        return;
      }
      const payload = wire.slice(split + 4);
      if (payload.length < expected.length) return;
      if (payload !== expected.toString()) { socket.destroy(); return; }
      clearTimeout(timeout);
      primed++;
      primedSockets.add(socket);
      socket.removeAllListeners("data");
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code ?? "ERROR";
      codes[code] = (codes[code] ?? 0) + 1;
    });
    socket.once("close", () => {
      clearTimeout(timeout);
      sockets.delete(socket);
      primedSockets.delete(socket);
    });
  }
  try {
    const rampEnd = now() + level * 5 + 30000;
    while (attempted < level && now() < rampEnd) {
      signal.throwIfAborted();
      const batch = Math.min(level - attempted, 10);
      for (let i = 0; i < batch; i++) prime();
      await sleep(50);
    }
    while (sockets.size > primedSockets.size && now() < rampEnd) {
      signal.throwIfAborted();
      await sleep(25);
    }
    await sleep(smoke ? 200 : 10000);
    signal.throwIfAborted();
    const start = now();
    const duration = smoke ? 1200 : 30000;
    const liveStart = primedSockets.size;
    measure(start, start + duration);
    await sleep(duration);
    signal.throwIfAborted();
    return {
      start, end: start + duration, attempted, established, primed, rejected, timeouts, codes,
      liveStart, liveEnd: primedSockets.size, closed: attempted - sockets.size,
    };
  } finally {
    for (const socket of sockets) socket.destroy();
  }
}

export async function httpLoad(port: number, level: number, reuse: boolean, smoke: boolean, measure: Window, signal: AbortSignal) {
  const agent = new Agent({ keepAlive: reuse, maxSockets: level, maxFreeSockets: level });
  const latency = createHistogram({ lowest: 1, highest: deadlineMs * 1000, figures: 3 });
  const start = now() + (smoke ? 300 : 10000);
  const end = start + (smoke ? 1200 : 30000);
  let attempted = 0, success = 0, okInWindow = 0, finishedInWindow = 0;
  let errors = 0, timeouts = 0, connects = 0, warmConnects = 0, connectErrors = 0;
  const codes: Record<string, number> = {};
  const ports = new Set<number>();
  const warm = { attempted: 0, success: 0, errors: 0, timeouts: 0 };
  const marker = setTimeout(() => measure(start, end), Math.max(0, start - now()));
  async function worker() {
    for (;;) {
      signal.throwIfAborted();
      const begin = now();
      if (begin >= end) return;
      const measuring = begin >= start;
      if (measuring) attempted++; else warm.attempted++;
      await new Promise<void>(resolve => {
        let received = 0, valid = true, settled = false, connecting = false;
        const req = get({ host, port, path: "/", agent, headers: {
          "Accept-Encoding": "identity", Connection: reuse ? "keep-alive" : "close",
        } }, res => {
          valid = res.statusCode === 200 && !res.headers["content-encoding"];
          res.on("data", (chunk: Buffer) => {
            valid &&= expected.subarray(received, received + chunk.length).equals(chunk);
            received += chunk.length;
          });
          res.once("end", () => finish(valid && received === expected.length && res.complete
            ? "ok" : "HTTP_" + res.statusCode + "_OR_BODY"));
          res.once("error", (e: NodeJS.ErrnoException) => finish(e.code ?? "RESPONSE"));
        });
        const timer = setTimeout(() => { req.destroy(); finish("DEADLINE"); }, deadlineMs);
        req.on("socket", socket => {
          if (!socket.connecting) return;
          connecting = true;
          socket.once("connect", () => {
            connecting = false;
            if (measuring) {
              connects++;
              if (socket.localPort) ports.add(socket.localPort);
            } else warmConnects++;
          });
        });
        req.once("error", (e: NodeJS.ErrnoException) => finish(e.code ?? "REQUEST"));
        function finish(result: string) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const done = now();
          if (done - begin >= deadlineMs) result = "DEADLINE";
          if (measuring) {
            if (done < end) finishedInWindow++;
            if (result === "ok") {
              success++;
              if (done < end) okInWindow++;
              latency.record(Math.max(1, Math.round((done - begin) * 1000)));
            } else {
              if (result === "DEADLINE") timeouts++; else errors++;
              if (connecting) connectErrors++;
              codes[result] = (codes[result] ?? 0) + 1;
            }
          } else if (result === "ok") warm.success++;
          else if (result === "DEADLINE") warm.timeouts++;
          else warm.errors++;
          resolve();
        }
      });
    }
  }
  try {
    await Promise.all(Array.from({ length: level }, worker));
    assert.equal(success + errors + timeouts, attempted);
    assert.equal(latency.count, success);
    return {
      start, end, attempted, success, okInWindow, errors, timeouts, codes, warm, connects, warmConnects,
      connectErrors, pendingAtEnd: attempted - finishedInWindow, distinctLocalPorts: ports.size,
      minPort: ports.size ? Math.min(...ports) : null, maxPort: ports.size ? Math.max(...ports) : null,
      rps: okInWindow * 1000 / (end - start),
      latencyMs: [50, 95, 99].map(p => success ? latency.percentile(p) / 1000 : null),
    };
  } finally {
    clearTimeout(marker);
    agent.destroy();
  }
}
