import { reasons } from "../core/errors.ts";
import { soWrite, type TCPConn } from "../core/tcp.ts";
import { fieldDelete, fieldValue, validateHeader } from "./headers.ts";
import type { HTTPRes } from "./types.ts";

export function encodeHTTPResp(res: HTTPRes): Buffer {
  const reason = res.reason ?? reasons[res.code] ?? "";
  if (!Number.isInteger(res.code) || res.code < 100 || res.code > 599 ||
      !fieldValue.test(reason) || !Number.isSafeInteger(res.body.length) || res.body.length < 0) {
    throw new Error("Invalid response");
  }
  const headers = res.headers.slice();
  for (const header of headers) validateHeader(header, 500);
  fieldDelete(headers, "content-length");
  fieldDelete(headers, "transfer-encoding");
  const lines = [
    "HTTP/1.1 " + res.code + " " + reason,
    "Content-Length: " + res.body.length,
    ...headers.map(line => line.toString("latin1")),
  ];
  return Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
}

export async function writeHTTPResp(conn: TCPConn, res: HTTPRes, method: string): Promise<void> {
  await soWrite(conn, encodeHTTPResp(res));
  if (method === "HEAD") return;
  let remaining = res.body.length;
  while (remaining > 0) {
    const chunk = await res.body.read();
    if (!chunk.length || chunk.length > remaining) throw new Error("Incorrect response length");
    await soWrite(conn, chunk);
    remaining -= chunk.length;
  }
}
