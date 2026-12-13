import { bufPop, bufPush, bufView, type DynBuf } from "../core/buffer.ts";
import { HTTPError, UpstreamError } from "../core/errors.ts";
import { soRead, type TCPConn } from "../core/tcp.ts";
import { fieldGetAll, token, validateHeader } from "./headers.ts";
import { kMaxHeaderLen } from "./parser.ts";
import type { BodyReader, HTTPReq, HTTPResHead } from "./types.ts";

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

export function readerFromGenerator(gen: AsyncGenerator<Buffer>): BodyReader {
  let closing: Promise<void> | undefined;
  return {
    length: -1,
    async read() {
      while (!closing) {
        const next = await gen.next();
        if (next.done) break;
        if (next.value.length) return next.value;
      }
      return empty;
    },
    close: () => closing ??= gen.return(undefined).then(() => {}),
  };
}

export function readerFromChunked(conn: TCPConn, buf: DynBuf, maxBytes = Number.MAX_SAFE_INTEGER): BodyReader {
  async function line(limit: number, status = 400): Promise<Buffer> {
    let scan = 0;
    for (;;) {
      const view = bufView(buf).subarray(0, limit);
      const end = view.indexOf("\r\n", scan);
      if (end >= 0) {
        const value = Buffer.from(view.subarray(0, end));
        bufPop(buf, end + 2);
        return value;
      }
      if (view.length === limit) throw new HTTPError(status, "Invalid chunk framing");
      scan = Math.max(0, view.length - 1);
      const data = await soRead(conn);
      if (!data.length) throw new HTTPError(400, "Unexpected EOF");
      bufPush(buf, data);
    }
  }

  async function* chunks() {
    let budget = maxBytes;
    for (;;) {
      const text = (await line(kMaxHeaderLen)).toString("latin1");
      const hex = /^([0-9a-fA-F]+)(?:[ \t]*;[\t\x20-\x7e\x80-\xff]*)?$/.exec(text)?.[1];
      const size = hex ? Number.parseInt(hex, 16) : NaN;
      if (!Number.isSafeInteger(size)) throw new HTTPError(400, "Invalid chunk size");
      if (!size) break;
      if (size > budget) throw new HTTPError(413, "Request body too large");
      budget -= size;
      const payload = readerFromConnLength(conn, buf, size);
      for (;;) {
        const data = await payload.read();
        if (!data.length) break;
        yield data;
      }
      await line(2);
    }
    let remaining = kMaxHeaderLen;
    for (;;) {
      const trailer = await line(remaining, 413);
      if (!trailer.length) return;
      validateHeader(trailer);
      if (/^(content-length|transfer-encoding|host):/i.test(trailer.toString("latin1"))) {
        throw new HTTPError(400, "Invalid trailer");
      }
      remaining -= trailer.length + 2;
    }
  }
  // Keep the request readable for drain even if its response wrapper closes early.
  return { length: -1, read: readerFromGenerator(chunks()).read };
}

export function readerFromReq(conn: TCPConn, buf: DynBuf, req: HTTPReq, maxBytes = Number.MAX_SAFE_INTEGER): BodyReader {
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
    return readerFromChunked(conn, buf, maxBytes);
  }

  const length = contentLength(lengths);
  if (noBody && length) throw new HTTPError(400, "Invalid Content-Length");
  if (length > maxBytes) throw new HTTPError(413, "Request body too large");
  return length ? readerFromConnLength(conn, buf, length) : readerFromMemory(empty);
}

function contentLength(lengths: Buffer[]): number {
  let length: number | undefined;
  for (const value of lengths) {
    const text = value.toString("latin1");
    const n = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) ||
        (length !== undefined && length !== n)) {
      throw new HTTPError(400, "Invalid Content-Length");
    }
    length = n;
  }
  return length ?? 0;
}

export function readerFromEOF(conn: TCPConn, buf: DynBuf): BodyReader {
  return {
    length: -1,
    async read() {
      if (!buf.length) return soRead(conn);
      const data = Buffer.from(bufView(buf));
      bufPop(buf, buf.length);
      return data;
    },
  };
}

export function readerFromRes(conn: TCPConn, buf: DynBuf, reqMethod: string, res: HTTPResHead): BodyReader {
  if (reqMethod === "HEAD" || res.code < 200 || res.code === 204 || res.code === 304) return readerFromMemory(empty);
  const encodings = fieldGetAll(res.headers, "transfer-encoding");
  if (encodings.length) {
    if (encodings.length !== 1 || encodings[0]!.toString("latin1").toLowerCase() !== "chunked") {
      throw new UpstreamError("BAD_RESPONSE", "Unsupported transfer coding");
    }
    return readerFromChunked(conn, buf);
  }
  const lengths = fieldGetAll(res.headers, "content-length");
  if (!lengths.length) return readerFromEOF(conn, buf);
  try {
    return readerFromConnLength(conn, buf, contentLength(lengths));
  } catch {
    throw new UpstreamError("BAD_RESPONSE", "Invalid upstream Content-Length");
  }
}
