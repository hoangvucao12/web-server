import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { soInit, soRead, soWrite, type TCPConn } from "../src/core/tcp.ts";
import { createHTTPServer } from "../src/http/server.ts";
import { encodeHTTPResp } from "../src/http/writer.ts";
import { readerFromMemory } from "../src/http/body.ts";
import { bufPush, bufView, type DynBuf } from "../src/core/buffer.ts";
import { fieldDelete, fieldGet, fieldGetAll } from "../src/http/headers.ts";
import { cutHeaderBlock, parseHTTPReq } from "../src/http/parser.ts";

const get = "GET / HTTP/1.1\r\nHost: local\r\n";
const post = "POST /echo HTTP/1.1\r\nHost: local\r\n";

function emptyBuffer(): DynBuf {
  return { data: Buffer.alloc(0), offset: 0, length: 0 };
}

test("fragmented header preserves raw bytes and survives buffer reuse", () => {
  const buf = emptyBuffer();
  const head = Buffer.from("POST /\xff HTTP/1.1\r\nHost: local\r\nX: \t\xfe \t\r\nx: 2\r\n\r\n", "latin1");
  for (const byte of head.subarray(0, -1)) {
    bufPush(buf, Buffer.from([byte]));
    assert.equal(cutHeaderBlock(buf), null);
  }
  bufPush(buf, Buffer.from("\nnext"));
  const block = cutHeaderBlock(buf);
  assert(block);
  assert.equal(bufView(buf).toString(), "next");
  buf.data.fill(0);
  const req = parseHTTPReq(block);
  assert.deepEqual(req.uri, Buffer.from([47, 255]));
  assert.deepEqual(fieldGetAll(req.headers, "X"), [Buffer.from([254]), Buffer.from("2")]);
  fieldDelete(req.headers, "x");
  assert.deepEqual(fieldGetAll(req.headers, "X"), []);
  assert.equal(fieldGet(req.headers, "HOST")?.toString(), "local");
});

function sizedHeader(size: number) {
  const prefix = get + "X: ";
  return prefix + "a".repeat(size - prefix.length - 4) + "\r\n\r\n";
}

test("8192-byte limit includes the delimiter but excludes following bytes", () => {
  const buf = emptyBuffer();
  bufPush(buf, Buffer.from(sizedHeader(8192) + sizedHeader(8193)));
  assert.equal(cutHeaderBlock(buf)?.length, 8192);
  assert.throws(() => cutHeaderBlock(buf), { code: 413 });
  const unfinished = emptyBuffer();
  bufPush(unfinished, Buffer.alloc(8192, 65));
  assert.throws(() => cutHeaderBlock(unfinished), { code: 413 });
});

test("rejects malformed request lines, host and header fields", () => {
  for (const text of [
    "GE(T / HTTP/1.1\r\nHost: local", "GET  / HTTP/1.1", "GET / HTTP/2.0",
    "GET /\t HTTP/1.0", "GET / HTTP/1.1", get + "Host: other",
    get + "a : b", get + "bad", get + "X: a\rb", get + "X: a\nb",
    get + "X: a\r\n folded", get + "X: \0", get + ": x",
  ]) {
    assert.throws(() => parseHTTPReq(Buffer.from(text + "\r\n\r\n")), { code: 400 });
  }
});

const timeout = 10_000;
const host = "127.0.0.1";
const hello = "hello world.\n";

async function listen(t: TestContext, handler?: Parameters<typeof createHTTPServer>[0]) {
  const server = createHTTPServer(handler);
  const sockets = new Set<Socket>();
  server.on("connection", socket => sockets.add(socket));
  t.after(async () => {
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await stopped;
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return () => {
    const socket = createConnection({ host, port: address.port, noDelay: true });
    sockets.add(socket);
    return soInit(socket);
  };
}

async function receive(conn: TCPConn): Promise<string> {
  let response = "";
  for (;;) {
    const data = await soRead(conn);
    if (!data.length) return response;
    response += data.toString("latin1");
    assert(response.length < 65536);
  }
}

function ok(length: number, close = false) {
  return "HTTP/1.1 200 OK\r\nContent-Length: " + length +
    (close ? "\r\nConnection: close" : "") + "\r\n\r\n";
}

test("drains ignored 10 KiB body and preserves pipelined GET", { timeout }, async t => {
  const conn = (await listen(t))();
  conn.socket.write("POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 10240\r\n\r\n" +
    "x".repeat(10240) + get + "Connection: keep-alive, CLOSE\r\n\r\n");
  assert.equal(await receive(conn), ok(13) + hello + ok(13, true) + hello);
});

test("binary echo, matching duplicate lengths, HEAD and HTTP/1.0 close", { timeout }, async t => {
  const conn = (await listen(t))();
  const body = "\xff\0\r\n".repeat(2000);
  conn.socket.write(Buffer.from(post + "Content-Length: 8000\r\ncontent-length:\t8000\r\n\r\n" +
    body + "HEAD / HTTP/1.1\r\nHost: local\r\nContent-Length: 0\r\n\r\n" +
    "GET / HTTP/1.0\r\n\r\n" + get + "\r\n", "latin1"));
  assert.equal(await receive(conn), ok(8000) + body + ok(13) + ok(13, true) + hello);
});

test("rejects invalid framing and headers before routing and closes", { timeout }, async t => {
  const connect = await listen(t);
  const cases: [string, number][] = [
    [sizedHeader(8193), 413],
    [post + "Content-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n", 400],
    [post + "Content-Length: 1\r\nContent-Length: 2\r\n\r\n", 400],
    [post + "Transfer-Encoding: chunked\r\n\r\n", 501],
    [post + "Transfer-Encoding: chunked, gzip\r\n\r\n", 400],
    [get + "Content-Length: 1\r\n\r\n", 400],
    ["HEAD / HTTP/1.1\r\nHost: local\r\nTransfer-Encoding: chunked\r\n\r\n", 400],
    [get + "X: a\rb\r\n\r\n", 400],
  ];
  for (const length of ["", "-1", "+1", "3.0", "2,2", "1e2", "9007199254740992"]) {
    cases.push([post + "Content-Length: " + length + "\r\n\r\n", 400]);
  }
  for (const [request, status] of cases) {
    const conn = connect();
    conn.socket.write(request + get + "\r\n");
    const response = await receive(conn);
    assert(response.startsWith("HTTP/1.1 " + status + " "), response);
    assert.match(response, /\r\nConnection: close\r\n/i);
    assert.equal(response.split("HTTP/1.1").length, 2);
  }
});

test("distinguishes clean EOF, partial header and truncated echo", { timeout }, async t => {
  const connect = await listen(t);
  const idle = connect();
  idle.socket.end();
  assert.equal(await receive(idle), "");
  const incomplete = connect();
  incomplete.socket.end(get);
  assert.match(await receive(incomplete), /^HTTP\/1.1 400 Bad Request\r\n/);
  const short = connect();
  short.socket.end(post + "Content-Length: 5\r\n\r\nab");
  assert.equal(await receive(short), ok(5) + "ab");
});

test("writer owns framing and rejects invalid response fields and reason", () => {
  const body = readerFromMemory(Buffer.from("a"));
  const res = { code: 200, body, headers: [Buffer.from("Content-Length: 99"), Buffer.from("Transfer-Encoding: chunked")] };
  assert.equal(encodeHTTPResp(res).toString(), ok(1));
  assert.throws(() => encodeHTTPResp({ ...res, headers: [Buffer.from("X: a\r\nb")] }));
  assert.throws(() => encodeHTTPResp({ ...res, reason: "OK\nbad" }));
});

test("invalid handler header returns 500 before writing and releases the reader", { timeout }, async t => {
  let closed = 0;
  const connect = await listen(t, () => ({
    code: 200, headers: [Buffer.from("Invalid")],
    body: { ...readerFromMemory(Buffer.alloc(0)), async close() { closed++; } },
  }));
  const conn = connect();
  conn.socket.write(get + "\r\n");
  assert.match(await receive(conn), /^HTTP\/1.1 500 Internal Server Error\r\n/);
  assert.equal(closed, 1);
});

test("releases response resources before waiting for the remaining upload", { timeout }, async t => {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const connect = await listen(t, () => ({
    code: 200, headers: [],
    body: { ...readerFromMemory(Buffer.alloc(0)), async close() { release(); } },
  }));
  const conn = connect();
  conn.socket.write(post + "Content-Length: 3\r\n\r\n");
  await released;
  conn.socket.end("abc" + get + "\r\n");
  assert.equal(await receive(conn), ok(0) + ok(0));
});

test("client reset closes the response reader once and stops production", { timeout }, async t => {
  let closed = 0;
  let reads = 0;
  let done!: () => void;
  const cleanup = new Promise<void>(resolve => { done = resolve; });
  const block = Buffer.alloc(65536);
  const connect = await listen(t, () => ({
    code: 200, headers: [], body: {
      length: 1600 * block.length,
      async read() { return ++reads <= 1600 ? block : Buffer.alloc(0); },
      async close() { closed++; done(); },
    },
  }));
  const client = connect();
  client.socket.write(get + "\r\n");
  assert((await soRead(client)).length > 0);
  client.socket.resetAndDestroy();
  await cleanup;
  assert.equal(closed, 1);
  assert(reads < 1600);
});

test("streams 100 MiB through /echo with matching SHA-256 and bounded RSS", { timeout: 30_000 }, async t => {
  const conn = (await listen(t))();
  const size = 100 * 1024 * 1024;
  const block = Buffer.alloc(65536, 0xa5);
  const input = createHash("sha256");
  const output = createHash("sha256");
  const start = process.memoryUsage.rss();
  let peak = start;
  let sent = 0;

  async function upload() {
    await soWrite(conn, Buffer.from(post + "Connection: close\r\nContent-Length: " + size + "\r\n\r\n"));
    while (sent < size) {
      block.writeUInt32BE(sent);
      input.update(block);
      await soWrite(conn, block);
      sent += block.length;
    }
  }

  async function download() {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert(sent < size, "paused client must backpressure upload");
    const header = Buffer.from(ok(size, true));
    let offset = 0;
    let received = 0;
    for (;;) {
      const data = await soRead(conn);
      if (!data.length) break;
      const n = Math.min(header.length - offset, data.length);
      if (n) assert.deepEqual(data.subarray(0, n), header.subarray(offset, offset + n));
      offset += n;
      output.update(data.subarray(n));
      received += data.length - n;
      peak = Math.max(peak, process.memoryUsage.rss());
    }
    assert.equal(received, size);
  }

  await Promise.all([upload(), download()]);
  const digest = output.digest("hex");
  assert.equal(digest, input.digest("hex"));
  t.diagnostic("SHA-256 " + digest + ", RSS start/peak/delta bytes " + [start, peak, peak - start].join("/"));
  assert(peak - start < 64 * 1024 * 1024);
});
