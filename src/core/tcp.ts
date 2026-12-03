import assert from "node:assert/strict";
import type { Socket } from "node:net";

export type TCPConn = {
  socket: Socket;
  err: null | Error;
  ended: boolean;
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

export async function soRead(conn: TCPConn): Promise<Buffer> {
  assert(conn.reader === null, "Concurrent reads on a TCP connection");
  if (conn.err) throw conn.err;
  if (conn.ended) return Buffer.alloc(0);
  if (conn.socket.destroyed) throw conn.socket.errored ?? new Error("Socket closed before EOF");

  return new Promise((resolve, reject) => {
    conn.reader = { resolve, reject };
    conn.socket.resume();
  });
}

export async function soWrite(conn: TCPConn, data: Buffer): Promise<void> {
  const { socket } = conn;
  if (conn.err) throw conn.err;
  if (!socket.writable) throw socket.errored ?? new Error("Socket is no longer writable");

  return new Promise((resolve, reject) => {
    let written = false;
    let needsDrain = true;
    let drained = false;

    function cleanup() {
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
        complete();
      });
    } catch (error) {
      fail(error);
    }
  });
}
