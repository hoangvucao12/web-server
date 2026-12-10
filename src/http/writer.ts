import { reasons } from "../core/errors.ts";
import { soWrite, type TCPConn } from "../core/tcp.ts";
import { fieldDelete, fieldValue, validateHeader } from "./headers.ts";
import type { HTTPRes } from "./types.ts";

export function encodeHTTPResp(res: HTTPRes, version = "1.1"): Buffer {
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
  if (res.body.length >= 0) lines.push("Content-Length: " + res.body.length);
  else if (version === "1.1") lines.push("Transfer-Encoding: chunked");
  for (const header of headers) lines.push(header.toString("latin1"));
  return Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
}

const crlf = Buffer.from("\r\n");

export async function writeHTTPResp(conn: TCPConn, res: HTTPRes, method: string, version = "1.1",
  commitHeader = () => encodeHTTPResp(res, version)): Promise<void> {
  if (res.body.length < 0 && method !== "HEAD") {
    // Validate the first chunk before committing the response status.
    let chunk = await res.body.read();
    await soWrite(conn, commitHeader());
    const chunked = version === "1.1";
    while (chunk.length) {
      if (chunked) await soWrite(conn, Buffer.from(chunk.length.toString(16) + "\r\n"));
      await soWrite(conn, chunk);
      if (chunked) await soWrite(conn, crlf);
      chunk = await res.body.read();
    }
    if (chunked) await soWrite(conn, Buffer.from("0\r\n\r\n"));
    return;
  }
  await soWrite(conn, commitHeader());
  if (method === "HEAD") return;
  let remaining = res.body.length;
  while (remaining > 0) {
    const chunk = await res.body.read();
    if (!chunk.length || chunk.length > remaining) throw new Error("Incorrect response length");
    await soWrite(conn, chunk);
    remaining -= chunk.length;
  }
}
