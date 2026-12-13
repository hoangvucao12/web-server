import { HTTPError, reasons, UpstreamError } from "../core/errors.ts";
import { soWrite, type TCPConn } from "../core/tcp.ts";
import { fieldDelete, fieldGetAll, fieldValue, token, validateHeader } from "./headers.ts";
import { kMaxHeaderLen } from "./parser.ts";
import type { BodyReader, HTTPReq, HTTPRes } from "./types.ts";

export function encodeHTTPReq(req: HTTPReq): Buffer {
  const target = req.uri.toString("latin1");
  if (!token.test(req.method) || !target.startsWith("/") || /[\x00-\x20\x7f]/.test(target)) {
    throw new HTTPError(400, "Invalid upstream request line");
  }
  const lines = [req.method + " " + target + " HTTP/1.1"];
  for (const header of req.headers) {
    validateHeader(header);
    lines.push(header.toString("latin1"));
  }
  const data = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
  if (data.length > kMaxHeaderLen) throw new HTTPError(413, "header is too large");
  return data;
}

export function encodeRequestHead(req: HTTPReq, body: BodyReader): Buffer {
  const headers = req.headers.slice();
  fieldDelete(headers, "content-length");
  fieldDelete(headers, "transfer-encoding");
  headers.push(Buffer.from(body.length < 0 ? "Transfer-Encoding: chunked" : "Content-Length: " + body.length));
  return encodeHTTPReq({ ...req, headers });
}

export async function writeHTTPReq(conn: TCPConn, req: HTTPReq | Buffer, body: BodyReader): Promise<void> {
  await soWrite(conn, Buffer.isBuffer(req) ? req : encodeRequestHead(req, body));
  if (body.length < 0) return writeStream(conn, body, await body.read(), true);
  await writeFixed(conn, body);
}

export function encodeHTTPResp(res: HTTPRes, version = "1.1", method = ""): Buffer {
  const reason = res.reason ?? reasons[res.code] ?? "";
  if (!Number.isInteger(res.code) || res.code < 100 || res.code > 599 ||
      !fieldValue.test(reason) || !Number.isSafeInteger(res.body.length)) {
    throw new Error("Invalid response");
  }
  const headers = res.headers.slice();
  for (const header of headers) validateHeader(header, 500);
  fieldDelete(headers, "content-length");
  fieldDelete(headers, "transfer-encoding");
  const lines = ["HTTP/1.1 " + res.code + " " + reason];
  if (res.code >= 200 && res.code !== 204) {
    if (res.code === 304 || (method === "HEAD" && res.source === "upstream")) {
      const lengths = fieldGetAll(res.headers, "content-length").map(value => value.toString("latin1"));
      const first = lengths[0];
      if (first && /^\d+$/.test(first) && Number.isSafeInteger(Number(first)) && lengths.every(n => n === first)) {
        lines.push("Content-Length: " + first);
      }
    } else if (res.body.length >= 0) lines.push("Content-Length: " + res.body.length);
    else if (version === "1.1") lines.push("Transfer-Encoding: chunked");
  }
  for (const header of headers) lines.push(header.toString("latin1"));
  const data = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
  if (data.length > kMaxHeaderLen) {
    if (res.source === "upstream") throw new UpstreamError("BAD_RESPONSE", "Forwarded header is too large");
    throw new HTTPError(500, "Response header is too large");
  }
  return data;
}

const crlf = Buffer.from("\r\n");

export async function writeHTTPResp(conn: TCPConn, res: HTTPRes, method: string, version = "1.1",
  commitHeader = () => encodeHTTPResp(res, version, method)): Promise<void> {
  const noBody = method === "HEAD" || res.code < 200 || res.code === 204 || res.code === 304;
  if (res.body.length < 0 && !noBody) {
    // Validate the first chunk before committing the response status.
    const chunk = await res.body.read();
    await soWrite(conn, commitHeader());
    return writeStream(conn, res.body, chunk, version === "1.1");
  }
  await soWrite(conn, commitHeader());
  if (noBody) return;
  await writeFixed(conn, res.body);
}

async function writeStream(conn: TCPConn, body: BodyReader, chunk: Buffer, chunked: boolean) {
  while (chunk.length) {
    if (chunked) await soWrite(conn, Buffer.from(chunk.length.toString(16) + "\r\n"));
    await soWrite(conn, chunk);
    if (chunked) await soWrite(conn, crlf);
    chunk = await body.read();
  }
  if (chunked) await soWrite(conn, Buffer.from("0\r\n\r\n"));
}

async function writeFixed(conn: TCPConn, body: BodyReader) {
  let remaining = body.length;
  while (remaining > 0) {
    const chunk = await body.read();
    if (!chunk.length || chunk.length > remaining) throw new Error("Incorrect body length");
    await soWrite(conn, chunk);
    remaining -= chunk.length;
  }
}
