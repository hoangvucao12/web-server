import { createServer } from "node:net";
import { bufPush, type DynBuf } from "../core/buffer.ts";
import { HTTPError } from "../core/errors.ts";
import { soInit, soRead, type TCPConn } from "../core/tcp.ts";
import { route } from "../router.ts";
import { readerFromMemory, readerFromReq } from "./body.ts";
import { fieldGetAll } from "./headers.ts";
import { cutHeaderBlock, parseHTTPReq } from "./parser.ts";
import { writeHTTPResp } from "./writer.ts";

async function readRequest(conn: TCPConn, buf: DynBuf) {
  let scanFrom = 0;
  for (;;) {
    const block = cutHeaderBlock(buf, scanFrom);
    if (block) return parseHTTPReq(block);
    scanFrom = Math.max(0, buf.length - 3);
    const bytes = await soRead(conn);
    if (!bytes.length) {
      if (buf.length) throw new HTTPError(400, "Unexpected EOF");
      return null;
    }
    bufPush(buf, bytes);
  }
}

function wantsClose(headers: Buffer[]): boolean {
  return fieldGetAll(headers, "connection").some(value =>
    value.toString("latin1").toLowerCase().split(",").some(option => option.trim() === "close"));
}

export async function serveClient(conn: TCPConn, handler = route): Promise<void> {
  const buf: DynBuf = { data: Buffer.alloc(0), offset: 0, length: 0 };
  let written = conn.socket.bytesWritten;
  try {
    for (;;) {
      const req = await readRequest(conn, buf);
      if (!req) return;
      const body = readerFromReq(conn, buf, req);
      const res = handler(req, body);
      try {
        const closing = wantsClose(res.headers);
        const close = closing || req.version === "1.0" || wantsClose(req.headers);
        if (close && !closing) res.headers.push(Buffer.from("Connection: close"));
        await writeHTTPResp(conn, res, req.method);
        if (close) return;
      } finally {
        await res.body.close?.();
      }
      while ((await body.read()).length > 0) {}
      written = conn.socket.bytesWritten;
    }
  } catch (error) {
    if (conn.socket.bytesWritten === written && !conn.err && conn.socket.writable) {
      await writeHTTPResp(conn, {
        code: error instanceof HTTPError ? error.code : 500,
        headers: [Buffer.from("Connection: close")],
        body: readerFromMemory(Buffer.alloc(0)),
      }, "");
    }
  } finally {
    conn.socket.destroy();
  }
}

export function createHTTPServer(handler = route) {
  return createServer({ pauseOnConnect: true, noDelay: true, allowHalfOpen: true }, socket => {
    void serveClient(soInit(socket), handler).catch(() => socket.destroy());
  });
}
