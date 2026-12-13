import { bufPop, bufView, type DynBuf } from "../core/buffer.ts";
import { HTTPError, UpstreamError } from "../core/errors.ts";
import { fieldGetAll, fieldValue, token, validateHeader } from "./headers.ts";
import type { HTTPReq, HTTPResHead } from "./types.ts";

export const kMaxHeaderLen = 8192;

export function parseHTTPRes(data: Buffer): HTTPResHead {
  if (data.length > kMaxHeaderLen || !data.subarray(-4).equals(Buffer.from("\r\n\r\n"))) {
    throw new UpstreamError("BAD_RESPONSE", "Invalid response header block");
  }
  const [line, ...fields] = data.toString("latin1", 0, data.length - 4).split("\r\n");
  const match = /^HTTP\/(1\.[01]) ([1-5]\d\d) (.*)$/.exec(line ?? "");
  if (!match || !fieldValue.test(match[3]!)) throw new UpstreamError("BAD_RESPONSE", "Invalid status line");
  const headers = fields.map(field => Buffer.from(field, "latin1"));
  try {
    for (const header of headers) validateHeader(header);
  } catch {
    throw new UpstreamError("BAD_RESPONSE", "Invalid upstream header");
  }
  return { version: match[1]!, code: Number(match[2]), reason: match[3]!, headers };
}

export function cutHeaderBlock(buf: DynBuf, scanFrom = 0): Buffer | null {
  const view = bufView(buf).subarray(0, kMaxHeaderLen);
  const end = view.indexOf("\r\n\r\n", scanFrom);
  if (end < 0) {
    if (view.length === kMaxHeaderLen) throw new HTTPError(413, "header is too large");
    return null;
  }
  const block = Buffer.from(view.subarray(0, end + 4));
  bufPop(buf, block.length);
  return block;
}

export function parseHTTPReq(data: Buffer): HTTPReq {
  if (data.length > kMaxHeaderLen) throw new HTTPError(413, "header is too large");
  const text = data.toString("latin1");
  if (!text.endsWith("\r\n\r\n")) throw new HTTPError(400, "Incomplete header");
  const [line, ...fields] = text.slice(0, -4).split("\r\n");
  const [method, target, protocol, extra] = (line ?? "").split(" ");
  if (!method || !token.test(method) || !target || /[\x00-\x20\x7f]/.test(target) ||
      (protocol !== "HTTP/1.1" && protocol !== "HTTP/1.0") || extra !== undefined) {
    throw new HTTPError(400, "Invalid request line");
  }
  const headers = fields.map(field => Buffer.from(field, "latin1"));
  for (const header of headers) validateHeader(header);
  const hosts = fieldGetAll(headers, "host");
  if (hosts.length > 1 || (protocol === "HTTP/1.1" && !hosts[0]?.length)) {
    throw new HTTPError(400, "Invalid Host");
  }
  return { method, uri: Buffer.from(target, "latin1"), version: protocol.slice(5), headers };
}
