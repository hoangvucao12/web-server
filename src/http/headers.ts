import { HTTPError } from "../core/errors.ts";

export const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
export const fieldValue = /^[\t\x20-\x7e\x80-\xff]*$/;

export function validateHeader(line: Buffer, status = 400): void {
  const colon = line.indexOf(":");
  if (colon < 1 || !token.test(line.toString("latin1", 0, colon)) ||
      !fieldValue.test(line.toString("latin1", colon + 1))) {
    throw new HTTPError(status, "Invalid header");
  }
}

function matches(line: Buffer, name: string): boolean {
  return line[name.length] === 58 &&
    line.toString("latin1", 0, name.length).toLowerCase() === name.toLowerCase();
}

function value(line: Buffer, start: number): Buffer {
  let end = line.length;
  while (line[start] === 32 || line[start] === 9) start++;
  while (end > start && (line[end - 1] === 32 || line[end - 1] === 9)) end--;
  return line.subarray(start, end);
}

export function fieldGet(headers: Buffer[], name: string): Buffer | undefined {
  const line = headers.find(line => matches(line, name));
  return line && value(line, name.length + 1);
}

export function fieldGetAll(headers: Buffer[], name: string): Buffer[] {
  return headers.filter(line => matches(line, name)).map(line => value(line, name.length + 1));
}

export function fieldDelete(headers: Buffer[], name: string): void {
  let keep = 0;
  for (const line of headers) {
    if (!matches(line, name)) headers[keep++] = line;
  }
  headers.length = keep;
}

const hopByHop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade"];

export function stripHopByHopHeaders(headers: Buffer[]): Buffer[] {
  const remove = new Set(hopByHop);
  for (const field of fieldGetAll(headers, "connection")) {
    for (const name of field.toString("latin1").split(",")) remove.add(name.trim().toLowerCase());
  }
  return headers.filter(line => !remove.has(line.toString("latin1", 0, line.indexOf(":")).toLowerCase()));
}

export function forwardRequestHeaders(headers: Buffer[], remoteAddress: string, authority: string): Buffer[] {
  const host = fieldGet(headers, "host");
  const result = stripHopByHopHeaders(headers);
  const chain = fieldGetAll(result, "x-forwarded-for").map(value => value.toString("latin1")).filter(Boolean);
  for (const name of ["host", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"]) fieldDelete(result, name);
  chain.push(remoteAddress);
  result.push(Buffer.from("Host: " + authority), Buffer.from("X-Forwarded-For: " + chain.join(", "), "latin1"),
    Buffer.from("X-Forwarded-Proto: http"));
  if (host) result.push(Buffer.from("X-Forwarded-Host: " + host.toString("latin1"), "latin1"));
  return result;
}
