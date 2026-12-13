import assert from "node:assert/strict";
import { createServer, Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { bufPush, bufView, type DynBuf } from "../src/core/buffer.ts";
import { soConnect, soInit } from "../src/core/tcp.ts";
import { readerFromGenerator, readerFromMemory, readerFromRes } from "../src/http/body.ts";
import { forwardRequestHeaders, stripHopByHopHeaders } from "../src/http/headers.ts";
import { encodeHTTPReq, writeHTTPReq } from "../src/http/writer.ts";
import { cutHeaderBlock, parseHTTPRes } from "../src/http/parser.ts";
import { requestUpstream } from "../src/proxy/client.ts";

function buffer(text = ""): DynBuf {
  const data = Buffer.from(text, "latin1");
  return { data, offset: 0, length: data.length };
}

function head(fields = "", code = 200) {
  return parseHTTPRes(Buffer.from("HTTP/1.1 " + code + " OK\r\n" + fields + "\r\n"));
}

test("response status and fields survive fragmentation and buffer compaction", () => {
  const buf = buffer();
  const header = "HTTP/1.0 201 New Item\r\nX: \xff\r\n\r\n";
  for (const byte of Buffer.from(header.slice(0, -1), "latin1")) {
    bufPush(buf, Buffer.from([byte]));
    assert.equal(cutHeaderBlock(buf), null);
  }
  bufPush(buf, Buffer.from("\nabc"));
  const parsed = parseHTTPRes(cutHeaderBlock(buf)!);
  assert.deepEqual(parsed, { version: "1.0", code: 201, reason: "New Item", headers: [Buffer.from("X: \xff", "latin1")] });
  assert.equal(bufView(buf).toString(), "abc");
  const prefix = "HTTP/1.1 200 \r\nX:";
  assert.equal(head("X: " + "a".repeat(8192 - 4 - "HTTP/1.1 200 OK\r\nX: ".length) + "\r\n").code, 200);
  assert.equal(parseHTTPRes(Buffer.from(prefix + "a\r\n\r\n")).reason, "");
  for (const line of ["HTTP/2 200 OK", "HTTP/1.1 099 OK", "HTTP/1.1 600 OK", "HTTP/1.1 20 OK",
    "HTTP/1.1 200 x\nx", "HTTP/1.1 200 OK\r\nX : y", prefix + "a".repeat(8193 - 4 - prefix.length)]) {
    assert.throws(() => parseHTTPRes(Buffer.from(line + "\r\n\r\n")), { kind: "BAD_RESPONSE" });
  }
});

test("response body precedence, metadata, chunk trailers and repeated EOF", async t => {
  const conn = soInit(new Socket());
  t.after(() => { conn.socket.destroy(); });
  conn.ended = true;
  for (const code of [100, 103, 200, 204, 304]) {
    const buf = buffer("next");
    const body = readerFromRes(conn, buf, code === 200 ? "HEAD" : "GET", head("Content-Length: 99\r\n", code));
    assert.equal((await body.read()).length, 0);
    assert.equal(buf.length, 4);
  }
  const cl = "Content-Length: ";
  for (const invalid of ["-1", "1.1", "9007199254740992", "2\r\nContent-Length: 3"]) {
    assert.throws(() => readerFromRes(conn, buffer(), "GET", head(cl + invalid + "\r\n")), { kind: "BAD_RESPONSE" });
  }
  assert.throws(() => readerFromRes(conn, buffer(), "GET", head("Transfer-Encoding: gzip, chunked\r\n")), { kind: "BAD_RESPONSE" });
  for (const [fields, data, rest] of [
    [cl + "3\r\n" + cl + "3\r\n", "abcnext", "next"],
    ["Transfer-Encoding: chunked\r\nContent-Length: 8\r\n", "3;ext=1\r\nabc\r\n0\r\nX: y\r\n\r\nnext", "next"],
    ["", "abc", ""],
  ] as const) {
    const buf = buffer(data);
    const body = readerFromRes(conn, buf, "GET", head(fields));
    assert.equal((await body.read()).toString(), "abc");
    assert.equal((await body.read()).length, 0);
    assert.equal((await body.read()).length, 0);
    assert.equal(bufView(buf).toString(), rest);
  }
  assert.equal((await readerFromRes(conn, buffer(), "GET", head(cl + "0\r\n")).read()).length, 0);
  await assert.rejects(readerFromRes(conn, buffer(), "GET", head(cl + "1\r\n")).read(), /EOF/);
});

const host = "127.0.0.1";
const req = { method: "POST", version: "1.1", uri: Buffer.from("/api?q=%FF"), headers: [Buffer.from("Host: local")] };

async function backend(t: TestContext, accept: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true, noDelay: true }, socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    accept(socket);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, host, resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return { port: address.port, sockets };
}

test("all Connection tokens are removed before creating forwarding fields", () => {
  const lines = ["Host: site:80", "X-Forwarded-For: a", "x-forwarded-for:\tb", "X-Forwarded-Proto: https",
    "Connection: keep-alive, X-secret-hop", "coNNection: \tx-other, host", "x-secret-hop: 1", "X-Other: 2",
    "Keep-Alive: 5", "TE: trailers", "Trailer: x", "Transfer-Encoding: chunked", "Upgrade: ws",
    "Proxy-Authenticate: abc", "Proxy-Authorization: def", "Set-Cookie: a", "Set-Cookie: b"];
  const headers = lines.map(line => Buffer.from(line));
  assert.deepEqual(stripHopByHopHeaders(headers).map(String), [...lines.slice(1, 4), ...lines.slice(-2)]);
  assert.deepEqual(forwardRequestHeaders(headers, host, "[::1]:123").map(String).sort(),
    ["Host: [::1]:123", "X-Forwarded-For: a, b, 127.0.0.1", "X-Forwarded-Proto: http",
      "X-Forwarded-Host: site:80", "Set-Cookie: a", "Set-Cookie: b"].sort());
  assert.deepEqual(headers.map(String), lines);
});

test("request writer generates a single framing and validates the start line", { timeout: 5000 }, async t => {
  assert.throws(() => encodeHTTPReq({ ...req, uri: Buffer.from("/\r\nX: 1") }));
  assert.throws(() => encodeHTTPReq({ ...req, headers: [Buffer.from("X: a\nb")] }));
  const received: string[] = [];
  const { port } = await backend(t, socket => {
    let bytes = "";
    socket.on("data", data => { bytes += data.toString("latin1"); });
    socket.on("end", () => received.push(bytes));
    socket.resume();
  });
  const payload = Buffer.from([255, 0, 7]);
  for (const body of [readerFromMemory(payload), readerFromGenerator((async function* () { yield payload; })())]) {
    const conn = await soConnect(host, port, 1000);
    try {
      await writeHTTPReq(conn, { ...req, headers: [...req.headers, Buffer.from("Content-Length: 25"),
        Buffer.from("Transfer-Encoding: chunked")] }, body);
      conn.socket.end();
      conn.socket.resume();
      await new Promise(resolve => conn.socket.once("close", resolve));
    } finally { conn.socket.destroy(); }
  }
  const line = "POST /api?q=%FF HTTP/1.1\r\nHost: local\r\n";
  assert.deepEqual(received, [line + "Content-Length: 3\r\n\r\n\xff\0\x07",
    line + "Transfer-Encoding: chunked\r\n\r\n3\r\n\xff\0\x07\r\n0\r\n\r\n"]);
});

async function exchange(t: TestContext, reply: (socket: Socket) => void, signal?: AbortSignal, ms = 500) {
  const { port } = await backend(t, socket => {
    socket.once("data", () => reply(socket));
    socket.resume();
  });
  return requestUpstream(req, readerFromMemory(Buffer.alloc(0)), {
    upstream: { id: "local", host, port }, connectTimeoutMs: 1000, responseHeaderTimeoutMs: ms,
    bodyIdleTimeoutMs: 1000, writeStallTimeoutMs: 1000,
  }, signal);
}

test("informational blocks, fragmented chunk and idempotent close", { timeout: 5000 }, async t => {
  const res = await exchange(t, socket => {
    socket.write("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\n\r\n" +
      "HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n3");
    setImmediate(() => socket.write("\r\nabc\r\n0\r\n\r\n"));
  });
  try {
    assert.equal(res.code, 201);
    assert.equal((await res.body.read()).toString(), "abc");
    assert.equal((await res.body.read()).length, 0);
  } finally { await Promise.all([res.body.close!(), res.body.close!()]); }
});

test("header deadline covers all 1xx, partial headers and silent peers", { timeout: 5000 }, async t => {
  for (const piece of ["HTTP/1.1 103 Early Hints\r\n\r\n", "a", ""]) {
    await assert.rejects(exchange(t, socket => {
      const timer = setInterval(() => socket.write(piece), 12);
      socket.once("close", () => clearInterval(timer));
    }, undefined, 80), { kind: "TIMEOUT" });
  }
  for (const bad of ["HTTP/1.1 101 Switching Protocols\r\n\r\n", "a".repeat(8193), "bad\r\n\r\n"]) {
    await assert.rejects(exchange(t, socket => socket.end(bad)), { kind: "BAD_RESPONSE" });
  }
  await assert.rejects(exchange(t, socket => socket.end("HTTP/1.")), { kind: "PREMATURE_CLOSE" });
});

test("upstream body errors stay upstream and abort wakes pending reads", { timeout: 5000 }, async t => {
  for (const [wire, kind] of [["Content-Length: 1\r\n\r\n", "PREMATURE_CLOSE"],
    ["Transfer-Encoding: chunked\r\n\r\nZ\r\n", "BAD_RESPONSE"]] as const) {
    const res = await exchange(t, socket => socket.end("HTTP/1.1 200 OK\r\n" + wire));
    try { await assert.rejects(res.body.read(), { kind }); }
    finally { await res.body.close!(); }
  }
  const controller = new AbortController();
  const res = await exchange(t, socket => socket.write("HTTP/1.1 200 OK\r\n\r\n"), controller.signal);
  const rejected = assert.rejects(res.body.read(), { name: "AbortError" });
  controller.abort();
  await Promise.all([res.body.close!(), rejected]);
  await assert.rejects(exchange(t, () => {}, controller.signal), { name: "AbortError" });
});

test("upload source failures retain identity and close the backend", { timeout: 3000 }, async t => {
  let closed!: () => void;
  const stopped = new Promise<void>(resolve => { closed = resolve; });
  const { port, sockets } = await backend(t, socket => {
    socket.once("close", closed);
    socket.resume();
  });
  const failure = new Error("upload failed");
  const body = { length: 1, async read(): Promise<Buffer> { throw failure; } };
  await assert.rejects(requestUpstream(req, body, {
    upstream: { id: "local", host, port }, connectTimeoutMs: 1000, responseHeaderTimeoutMs: 1000,
    bodyIdleTimeoutMs: 1000, writeStallTimeoutMs: 1000,
  }), error => error === failure);
  await stopped;
  assert.equal(sockets.size, 0);
});
