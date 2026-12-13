import { bufPush, type DynBuf } from "../core/buffer.ts";
import { HTTPError, UpstreamError } from "../core/errors.ts";
import { ConnectionTimeout, soConnect, soRead, withTimeout, type TCPConn } from "../core/tcp.ts";
import { readerFromRes } from "../http/body.ts";
import { cutHeaderBlock, parseHTTPRes } from "../http/parser.ts";
import type { BodyReader, HTTPReq, HTTPRes, HTTPResHead } from "../http/types.ts";
import { encodeRequestHead, writeHTTPReq } from "../http/writer.ts";

export type UpstreamNodeConfig = { id: string; host: string; port: number; weight?: number };

export type UpstreamOptions = {
  upstream: UpstreamNodeConfig;
  connectTimeoutMs: number;
  responseHeaderTimeoutMs: number;
  bodyIdleTimeoutMs: number;
  writeStallTimeoutMs: number;
};

function upstreamFailure(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (error instanceof ConnectionTimeout) return new UpstreamError("TIMEOUT", "Upstream I/O timeout");
  if (error instanceof HTTPError && error.message !== "Unexpected EOF") {
    return new UpstreamError("BAD_RESPONSE", "Invalid upstream framing");
  }
  return new UpstreamError("PREMATURE_CLOSE", "Upstream closed prematurely");
}

function readResponseHead(conn: TCPConn, buf: DynBuf, timeoutMs: number, signal?: AbortSignal): Promise<HTTPResHead> {
  return withTimeout(async () => {
    let scan = 0;
    for (;;) {
      const block = cutHeaderBlock(buf, scan);
      if (block) {
        const head = parseHTTPRes(block);
        if (head.code === 101) throw new UpstreamError("BAD_RESPONSE", "Unexpected upgrade");
        if (head.code >= 200) return head;
        scan = 0;
        continue;
      }
      scan = Math.max(0, buf.length - 3);
      const data = await soRead(conn);
      if (!data.length) throw new UpstreamError("PREMATURE_CLOSE", "Incomplete response");
      bufPush(buf, data);
    }
  }, timeoutMs, () => conn.socket.destroy(), signal);
}

export async function requestUpstream(req: HTTPReq, body: BodyReader, options: UpstreamOptions,
  signal?: AbortSignal): Promise<HTTPRes> {
  const { host, port } = options.upstream;
  const requestHead = encodeRequestHead(req, body);
  const conn = await soConnect(host, port, options.connectTimeoutMs, signal);
  const { socket } = conn;
  const closed = new Promise<void>(resolve => {
    if (socket.closed) resolve();
    else socket.once("close", resolve);
  });
  function close() {
    signal?.removeEventListener("abort", close);
    socket.destroy();
    return closed;
  }
  let transferred = false;
  signal?.addEventListener("abort", close);
  try {
    signal?.throwIfAborted();
    conn.writeStallTimeoutMs = options.writeStallTimeoutMs;
    let sourceFailed = false;
    try {
      await writeHTTPReq(conn, requestHead, {
        length: body.length,
        async read() {
          try { return await body.read(); }
          catch (error) {
            sourceFailed = true;
            throw error;
          }
        },
      });
    } catch (error) {
      if (sourceFailed) throw error;
      signal?.throwIfAborted();
      throw upstreamFailure(error);
    }
    const buf: DynBuf = { data: Buffer.alloc(0), offset: 0, length: 0 };
    try {
      const head = await readResponseHead(conn, buf, options.responseHeaderTimeoutMs, signal);
      conn.bodyIdleTimeoutMs = options.bodyIdleTimeoutMs;
      const reader = readerFromRes(conn, buf, req.method, head);
      transferred = true;
      return { ...head, source: "upstream", body: {
        length: reader.length,
        close,
        async read() {
          try { return await reader.read(); }
          catch (error) {
            signal?.throwIfAborted();
            throw upstreamFailure(error);
          }
        },
      } };
    } catch (error) {
      signal?.throwIfAborted();
      throw upstreamFailure(error);
    }
  } finally {
    if (!transferred) await close();
  }
}
