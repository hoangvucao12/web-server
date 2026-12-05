import { bufPop, bufPush, bufView, type DynBuf } from "../core/buffer.ts";
import { HTTPError } from "../core/errors.ts";
import { soRead, type TCPConn } from "../core/tcp.ts";
import { fieldGetAll, token } from "./headers.ts";
import type { BodyReader, HTTPReq } from "./types.ts";

const empty = Buffer.alloc(0);

export function readerFromMemory(data: Buffer): BodyReader {
  return {
    length: data.length,
    async read() {
      const chunk = data;
      data = empty;
      return chunk;
    },
  };
}

export function readerFromConnLength(conn: TCPConn, buf: DynBuf, length: number): BodyReader {
  let remaining = length;
  return {
    length,
    async read() {
      if (!remaining) return empty;
      if (buf.length) {
        // bufPop may compact the next request over this slice.
        const chunk = Buffer.from(bufView(buf).subarray(0, remaining));
        bufPop(buf, chunk.length);
        remaining -= chunk.length;
        return chunk;
      }
      const data = await soRead(conn);
      if (!data.length) throw new HTTPError(400, "Unexpected EOF");
      const n = Math.min(remaining, data.length);
      remaining -= n;
      if (n === data.length) return data;
      bufPush(buf, data.subarray(n));
      return data.subarray(0, n);
    },
  };
}

export function readerFromReq(conn: TCPConn, buf: DynBuf, req: HTTPReq): BodyReader {
  const lengths = fieldGetAll(req.headers, "content-length");
  const encodings = fieldGetAll(req.headers, "transfer-encoding");
  const noBody = req.method === "GET" || req.method === "HEAD";
  if (encodings.length) {
    if (lengths.length || noBody || req.version === "1.0") {
      throw new HTTPError(400, "Unexpected Transfer-Encoding");
    }
    const codings = encodings.flatMap(value => {
      const text = value.toString("latin1");
      if (/[\x80-\xff]/.test(text)) throw new HTTPError(400, "Invalid Transfer-Encoding");
      return text.toLowerCase().split(",").map(c => c.trim());
    });
    if (codings.pop() !== "chunked" || codings.some(c => !token.test(c) || c === "chunked")) {
      throw new HTTPError(400, "Invalid Transfer-Encoding");
    }
    throw new HTTPError(501, "Chunked requests are not supported");
  }

  let length: number | undefined;
  for (const value of lengths) {
    const text = value.toString("latin1");
    const n = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) ||
        (length !== undefined && length !== n) || (noBody && n > 0)) {
      throw new HTTPError(400, "Invalid Content-Length");
    }
    length = n;
  }
  return length ? readerFromConnLength(conn, buf, length) : readerFromMemory(empty);
}
