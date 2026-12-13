import { createServer, type Socket } from "node:net";
import { bufPush, type DynBuf } from "../core/buffer.ts";
import { HTTPError, UpstreamError } from "../core/errors.ts";
import { ConnectionTimeout, soInit, soRead, type TCPConn } from "../core/tcp.ts";
import { httpRespCompress } from "../features/compression.ts";
import { route } from "../router.ts";
import { readerFromMemory, readerFromReq } from "./body.ts";
import { fieldDelete, fieldGetAll } from "./headers.ts";
import { cutHeaderBlock, parseHTTPReq } from "./parser.ts";
import type { ServerConfig, ServerStats } from "./types.ts";
import { encodeHTTPResp, writeHTTPResp } from "./writer.ts";

const defaults: ServerConfig = {
  firstByteTimeoutMs: 5000, headerTimeoutMs: 10_000, bodyIdleTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5000, writeStallTimeoutMs: 15_000, shutdownGraceMs: 10_000,
  maxConnections: 1024, maxBodyBytes: 128 * 1024 * 1024, maxRequestsPerConnection: 1000,
};

function newStats(): ServerStats {
  return { connections: 0, activeRequests: 0, completedRequests: 0, errors: 0, overloadRejected: 0,
    timeouts: { firstByte: 0, header: 0, body: 0, keepAlive: 0, write: 0 } };
}

function newSession() {
  return { phase: "idle" as "idle" | "header" | "active" | "drain", stopping: false,
    controller: new AbortController() };
}

async function readRequest(conn: TCPConn, buf: DynBuf, config: ServerConfig,
  session: ReturnType<typeof newSession>, first: boolean) {
  if (!buf.length) {
    const bytes = await soRead(conn, first ? "firstByte" : "keepAlive",
      first ? config.firstByteTimeoutMs : config.keepAliveTimeoutMs);
    if (!bytes.length) return null;
    bufPush(buf, bytes);
  }
  session.phase = "header";
  // Leftover bytes after consuming a request came from the last socket read.
  const deadline = conn.receivedAt! + config.headerTimeoutMs;
  let scanFrom = 0;
  for (;;) {
    const block = cutHeaderBlock(buf, scanFrom);
    if (block) return parseHTTPReq(block);
    const left = deadline - performance.now();
    if (left <= 0) throw new ConnectionTimeout("header");
    scanFrom = Math.max(0, buf.length - 3);
    const bytes = await soRead(conn, "header", left);
    if (!bytes.length) throw new HTTPError(400, "Unexpected EOF");
    if (conn.receivedAt! >= deadline) throw new ConnectionTimeout("header");
    bufPush(buf, bytes);
  }
}

function wantsClose(headers: Buffer[]): boolean {
  return fieldGetAll(headers, "connection").some(value =>
    value.toString("latin1").toLowerCase().split(",").some(option => option.trim() === "close"));
}

export async function serveClient(conn: TCPConn, handler = route, config = defaults,
  stats = newStats(), session = newSession()): Promise<void> {
  const buf: DynBuf = { data: Buffer.alloc(0), offset: 0, length: 0 };
  const { controller } = session;
  let closeBody: (() => Promise<void>) | undefined;
  const abort = () => {
    controller.abort();
    void closeBody?.().catch(() => {});
  };
  conn.socket.once("close", abort);
  conn.socket.once("error", abort);
  conn.bodyIdleTimeoutMs = config.bodyIdleTimeoutMs;
  conn.writeStallTimeoutMs = config.writeStallTimeoutMs;
  let committed = false;
  try {
    for (let n = 1; !session.stopping; n++) {
      session.phase = "idle";
      committed = false;
      const req = await readRequest(conn, buf, config, session, n === 1);
      if (!req || session.stopping) return;
      session.phase = "active";
      stats.activeRequests++;
      try {
        const body = readerFromReq(conn, buf, req, config.maxBodyBytes);
        let res = await handler(req, body, controller.signal, {
          remoteAddress: conn.socket.remoteAddress ?? "",
          bodyIdleTimeoutMs: config.bodyIdleTimeoutMs,
          writeStallTimeoutMs: config.writeStallTimeoutMs,
        });
        let close = n === config.maxRequestsPerConnection || req.version === "1.0" || wantsClose(req.headers);
        try {
          controller.signal.throwIfAborted();
          if (res.source !== "upstream") res = httpRespCompress(req, res, controller.signal);
          if (res.body.close) {
            const reader = res.body;
            let closing: Promise<void> | undefined;
            closeBody = () => closing ??= Promise.resolve().then(() => reader.close!());
          }
          close ||= wantsClose(res.headers);
          await writeHTTPResp(conn, res, req.method, req.version, () => {
            if ((close || session.stopping) && !wantsClose(res.headers)) {
              fieldDelete(res.headers, "connection");
              res.headers.push(Buffer.from("Connection: close"));
            }
            const header = encodeHTTPResp(res, req.version, req.method);
            committed = true;
            return header;
          });
        } finally {
          try {
            if (closeBody) await closeBody();
            else await res.body.close?.();
          } finally { closeBody = undefined; }
        }
        controller.signal.throwIfAborted();
        if (!close && !session.stopping) {
          session.phase = "drain";
          try {
            while (!session.stopping && (await body.read()).length > 0) {}
          } catch (error) {
            if (!session.stopping || !conn.socket.destroyed) throw error;
          }
        }
        stats.completedRequests++;
        if (close) return;
      } finally {
        stats.activeRequests--;
      }
    }
  } catch (cause) {
    const error = conn.readTimeout ?? conn.socket.errored ?? cause;
    if (error instanceof ConnectionTimeout) {
      stats.timeouts[error.phase]++;
      if (error.phase === "firstByte" || error.phase === "keepAlive") return;
    }
    if (session.phase === "idle" || (session.stopping && session.phase === "header")) return;
    stats.errors++;
    if (!committed && !conn.err && conn.socket.writable && !conn.socket.destroyed) {
      await writeHTTPResp(conn, {
        code: error instanceof UpstreamError ? (error.kind === "TIMEOUT" ? 504 : 502) :
          error instanceof ConnectionTimeout ? 408 : error instanceof HTTPError ? error.code : 500,
        headers: [Buffer.from("Connection: close")], body: readerFromMemory(Buffer.alloc(0)),
      }, "");
    }
  } finally {
    conn.socket.off("close", abort);
    conn.socket.off("error", abort);
    if (conn.socket.writable) conn.socket.end(() => conn.socket.destroy());
    else conn.socket.destroy();
  }
}

const overloaded = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

export function createHTTPServer(handler = route, options: Partial<ServerConfig> = {}) {
  const config = { ...defaults, ...options };
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(defaults, key) || !Number.isSafeInteger(value) || value <= 0 ||
        (key.endsWith("Ms") && value > 0x7fffffff)) throw new RangeError("Invalid server option: " + key);
  }
  const stats = newStats();
  const sessions = new Map<Socket, ReturnType<typeof newSession>>();
  const rejecting = new Set<Socket>();
  const jobs = new Set<Promise<void>>();
  let stopping = false;
  let stopped: Promise<void> | undefined;
  const server = createServer({ pauseOnConnect: true, noDelay: true, allowHalfOpen: true }, socket => {
    if (stopping) { socket.destroy(); return; }
    if (sessions.size >= config.maxConnections) {
      stats.overloadRejected++;
      if (rejecting.size >= 16) { socket.destroy(); return; }
      rejecting.add(socket);
      const timer = setTimeout(() => socket.destroy(), 250);
      socket.once("error", () => socket.destroy());
      socket.once("close", () => { rejecting.delete(socket); clearTimeout(timer); });
      socket.end(overloaded, () => socket.destroy());
      return;
    }
    const session = newSession();
    sessions.set(socket, session);
    stats.connections++;
    socket.once("close", () => { sessions.delete(socket); stats.connections--; });
    const job = serveClient(soInit(socket), handler, config, stats, session).catch(() => { socket.destroy(); });
    jobs.add(job);
    void job.then(() => jobs.delete(job));
  });

  async function stop() {
    stopping = true;
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    const socketsClosed = [...sessions.keys(), ...rejecting].map(socket =>
      new Promise<void>(resolve => socket.once("close", resolve)));
    for (const socket of rejecting) socket.destroy();
    for (const [socket, session] of sessions) {
      session.stopping = true;
      if (session.phase !== "active") socket.destroy();
    }
    const timer = setTimeout(() => {
      for (const [socket, session] of sessions) {
        session.controller.abort();
        socket.destroy();
      }
    }, config.shutdownGraceMs);
    try { await Promise.all([closed, ...socketsClosed, ...jobs]); }
    finally { clearTimeout(timer); }
  }
  return Object.assign(server, {
    shutdown: () => stopped ??= stop(),
    stats: (): Readonly<ServerStats> => ({ ...stats, timeouts: { ...stats.timeouts } }),
  });
}
