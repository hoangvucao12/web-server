import assert from "node:assert/strict";
import { Socket } from "node:net";
import { UpstreamError } from "./errors.ts";

export type TimeoutPhase = "firstByte" | "header" | "body" | "keepAlive" | "write";

export class ConnectionTimeout extends Error {
  readonly phase: TimeoutPhase;

  constructor(phase: TimeoutPhase) {
    super("Connection timeout: " + phase);
    this.phase = phase;
  }
}

export type TCPConn = {
  socket: Socket;
  err: null | Error;
  ended: boolean;
  receivedAt?: number;
  readTimeout?: ConnectionTimeout;
  bodyIdleTimeoutMs?: number;
  writeStallTimeoutMs?: number;
  reader: null | {
    resolve: (value: Buffer) => void;
    reject: (reason: Error) => void;
  };
};

export function soInit(socket: Socket): TCPConn {
  socket.pause();
  const conn: TCPConn = {
    socket,
    err: socket.errored,
    ended: socket.readableEnded,
    reader: null,
  };

  function failRead(error: Error) {
    conn.err ??= error;
    const reader = conn.reader;
    conn.reader = null;
    reader?.reject(conn.err);
  }

  socket.on("data", (data: Buffer) => {
    conn.receivedAt = performance.now();
    socket.pause();
    const reader = conn.reader;
    conn.reader = null;
    reader?.resolve(data);
  });
  socket.once("end", () => {
    conn.ended = true;
    const reader = conn.reader;
    conn.reader = null;
    reader?.resolve(Buffer.alloc(0));
  });
  socket.on("error", failRead);
  socket.once("close", () => {
    if (!conn.ended) failRead(new Error("Socket closed before EOF"));
  });

  return conn;
}

export async function soRead(conn: TCPConn, phase: TimeoutPhase = "body", timeoutMs = conn.bodyIdleTimeoutMs): Promise<Buffer> {
  assert(conn.reader === null, "Concurrent reads on a TCP connection");
  if (conn.err) throw conn.err;
  if (conn.readTimeout) throw conn.readTimeout;
  if (conn.ended) return Buffer.alloc(0);
  if (conn.socket.destroyed) throw conn.socket.errored ?? new Error("Socket closed before EOF");

  return new Promise((resolve, reject) => {
    if (timeoutMs === undefined) {
      conn.reader = { resolve, reject };
    } else {
      const deadline = performance.now() + timeoutMs;
      const expire = () => {
        conn.readTimeout = new ConnectionTimeout(phase);
        reject(conn.readTimeout);
      };
      const timer = setTimeout(() => {
        conn.socket.pause();
        conn.reader = null;
        expire();
      }, Math.ceil(timeoutMs));
      conn.reader = {
        resolve(data) {
          clearTimeout(timer);
          if (performance.now() >= deadline) expire();
          else resolve(data);
        },
        reject(error) { clearTimeout(timer); reject(error); },
      };
    }
    conn.socket.resume();
  });
}

export async function soWrite(conn: TCPConn, data: Buffer): Promise<void> {
  if (data.length <= 65536) return writeSlice(conn, data);
  for (let offset = 0; offset < data.length; offset += 65536) {
    await writeSlice(conn, data.subarray(offset, offset + 65536));
  }
}

async function writeSlice(conn: TCPConn, data: Buffer): Promise<void> {
  const { socket } = conn;
  if (conn.err) throw conn.err;
  if (!socket.writable) throw socket.errored ?? new Error("Socket is no longer writable");

  return new Promise((resolve, reject) => {
    let written = false;
    let needsDrain = true;
    let drained = false;
    let timer: NodeJS.Timeout | undefined;
    if (conn.writeStallTimeoutMs !== undefined) {
      timer = setTimeout(() => {
        const error = new ConnectionTimeout("write");
        socket.destroy(error);
        fail(error);
      }, conn.writeStallTimeoutMs);
    }

    function cleanup() {
      clearTimeout(timer);
      timer = undefined;
      socket.off("error", fail);
      socket.off("close", onClose);
      socket.off("drain", onDrain);
    }

    function fail(error: unknown) {
      cleanup();
      reject(error);
    }

    function onClose() {
      fail(conn.err ?? new Error("Socket closed before write completed"));
    }

    function complete() {
      if (written && (!needsDrain || drained)) {
        cleanup();
        resolve();
      }
    }

    function onDrain() {
      timer?.refresh();
      drained = true;
      complete();
    }

    socket.once("error", fail);
    socket.once("close", onClose);
    socket.once("drain", onDrain);
    try {
      needsDrain = !socket.write(data, (error) => {
        if (error) {
          fail(error);
          return;
        }
        written = true;
        timer?.refresh();
        complete();
      });
    } catch (error) {
      fail(error);
    }
  });
}

export async function withTimeout<T>(run: () => Promise<T>, timeoutMs: number, cancel: () => void,
  signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const deadline = performance.now() + timeoutMs;
  let stop!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  const abort = () => stop(signal?.reason);
  const expired = () => new UpstreamError("TIMEOUT", "Upstream deadline exceeded");
  const timer = setTimeout(() => stop(expired()), timeoutMs);
  signal?.addEventListener("abort", abort);
  try {
    const result = await Promise.race([run(), stopped]);
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw expired();
    return result;
  } catch (error) {
    cancel();
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw expired();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export async function soConnect(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<TCPConn> {
  signal?.throwIfAborted();
  const socket = new Socket();
  const conn = soInit(socket);
  const closed = new Promise<void>(resolve => socket.once("close", resolve));
  try {
    await withTimeout(() => new Promise<void>((resolve, reject) => {
      function cleanup() {
        socket.off("error", failed);
        socket.off("close", failed);
        socket.off("connect", connected);
      }
      function failed() {
        cleanup();
        reject(new UpstreamError("CONNECT_FAILED", "Upstream connection failed", true));
      }
      function connected() {
        cleanup();
        resolve();
      }
      socket.once("error", failed);
      socket.once("close", failed);
      socket.once("connect", connected);
      socket.connect({ host, port, noDelay: true });
    }), timeoutMs, () => socket.destroy(), signal);
    return conn;
  } catch (error) {
    socket.destroy();
    await closed;
    if (signal?.aborted || error instanceof UpstreamError) throw error;
    throw new UpstreamError("CONNECT_FAILED", "Upstream connection failed", true);
  }
}
