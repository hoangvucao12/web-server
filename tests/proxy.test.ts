import assert from "node:assert/strict";
import * as http from "node:http";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { gzip } from "node:zlib";
import { createHTTPServer } from "../src/http/server.ts";
import { createRouter } from "../src/router.ts";

const host = "127.0.0.1";
const timeout = 8000;
const get = "GET /api HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n";

async function listen(t: TestContext, server: Server) {
  const sockets = new Set<Socket>();
  let connections = 0;
  server.on("connection", socket => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, host, resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return { port: address.port, sockets, connections: () => connections };
}

function mock(accept: (socket: Socket) => void) {
  return createServer({ pauseOnConnect: true, noDelay: true }, socket => {
    socket.once("data", () => accept(socket));
    socket.resume();
  });
}

async function proxy(t: TestContext, port: number, stripPrefix = false, responseHeaderTimeoutMs = 1000,
  limits: Parameters<typeof createHTTPServer>[1] = {}) {
  const handler = createRouter({ upstream: { id: "api", host, port }, pathPrefix: "/api", stripPrefix, responseHeaderTimeoutMs });
  const server = createHTTPServer(handler, limits);
  const proxy = await listen(t, server);
  t.after(() => server.shutdown());
  function connect() {
    const socket = createConnection({ host, port: proxy.port, noDelay: true });
    t.after(() => { socket.destroy(); });
    return socket;
  }
  async function wire(request: string, fin = false) {
    const socket = connect();
    if (fin) socket.end(request);
    else socket.write(request, "latin1");
    let response = "";
    for await (const bytes of socket) {
      response += bytes.toString("latin1");
      assert(response.length < 65536);
    }
    return response;
  }
  return { server, port: proxy.port, connect, wire };
}

test("AC1 methods, raw targets, stripPrefix and fresh backend sockets", { timeout }, async t => {
  const seen: string[] = [];
  const upstream = await listen(t, http.createServer((req, res) => {
    let body = "";
    req.on("data", bytes => { body += bytes.toString("latin1"); });
    req.on("end", () => {
      seen.push([req.method, req.url, body, req.headers["transfer-encoding"] ?? req.headers["content-length"]].join(" "));
      res.writeHead(201, "New Item", { "Content-Length": 3 });
      res.end("yes");
    });
  }));
  const { wire } = await proxy(t, upstream.port);
  const expected = [];
  for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD"]) {
    const body = method === "POST" || method === "PUT" ? "a\xffb" : "";
    const url = "/api/a%2Fb?x=%FF";
    const response = await wire(method + " " + url + " HTTP/1.1\r\nHost: local\r\nConnection: close\r\n" +
      "Content-Length: " + body.length + "\r\n\r\n" + body);
    assert.match(response, /^HTTP\/1\.1 201 New Item\r\nContent-Length: 3\r\n/);
    assert.equal(response.split("\r\n\r\n")[1], method === "HEAD" ? "" : "yes");
    expected.push([method, url, body, body.length].join(" "));
  }
  const stripped = await proxy(t, upstream.port, true);
  assert.match(await stripped.wire("POST /api?q=1 HTTP/1.1\r\nHost: local\r\nConnection: close\r\n" +
    "Transfer-Encoding: chunked\r\n\r\n1\r\na\r\n2\r\nbc\r\n0\r\nX-End: y\r\n\r\n"), /yes$/);
  assert.match(await stripped.wire(get.replace("/api", "/api/a%2Fb?x=%FF"), true), /yes$/);
  expected.push("POST /?q=1 abc chunked", "GET /a%2Fb?x=%FF  0");
  assert.deepEqual(seen, expected);
  assert.match(await wire(get.replace("/api", "/apix")), /hello world\.\n$/);
  assert.equal(upstream.connections(), expected.length);
});

test("AC2 forwarding fields, hop removal both ways and untouched backend encoding", { timeout }, async t => {
  const hop = "Connection: keep-alive, x-secret-hop\r\nConnection: x-other\r\nX-Secret-Hop: a\r\nX-Other: b\r\n" +
    "Keep-Alive: 5\r\nTE: trailers\r\nTrailer: X\r\nUpgrade: ws\r\nProxy-Authorization: x\r\nProxy-Authenticate: y\r\n";
  const received: string[] = [];
  const zipped = await new Promise<Buffer>((resolve, reject) => gzip("abc", (error, data) => error ? reject(error) : resolve(data)));
  const upstream = await listen(t, createServer({ pauseOnConnect: true, noDelay: true }, socket => {
    let raw = "";
    socket.on("data", bytes => {
      raw += bytes.toString("latin1");
      if (!raw.includes("\r\n\r\n")) return;
      received.push(raw);
      const encoding = received.length === 1 ? "" : "Content-Encoding: gzip\r\n";
      const body = encoding ? zipped : Buffer.from("abc");
      socket.write("HTTP/1.1 200 OK\r\n" + hop + encoding + "Content-Type: text/plain\r\nSet-Cookie: a\r\n" +
        "Set-Cookie: b\r\nContent-Length: " + body.length + "\r\n\r\n");
      socket.end(body);
    });
    socket.resume();
  }));
  const { wire } = await proxy(t, upstream.port);
  const forbidden = /^(keep-alive|te|trailer|upgrade|transfer-encoding|proxy-authenticate|proxy-authorization|x-secret-hop|x-other):/im;
  for (const chain of ["", "X-Forwarded-For: a\r\nX-Forwarded-For: b\r\n"]) {
    const response = await wire("GET /api HTTP/1.1\r\nHost: example:80\r\nAccept-Encoding: gzip\r\n" + hop +
      chain + "X-Forwarded-Proto: https\r\nX-Forwarded-Host: bad\r\nConnection: close\r\n\r\n");
    const raw = received.at(-1)!;
    assert.doesNotMatch(raw, forbidden);
    assert.doesNotMatch(raw, /^Connection:/im);
    assert(raw.includes("\r\nHost: 127.0.0.1:" + upstream.port + "\r\n"));
    assert(raw.includes("\r\nX-Forwarded-For: " + (chain ? "a, b, " : "") + host + "\r\n"));
    assert.match(raw, /\r\nX-Forwarded-Host: example:80\r\n/);
    assert.match(raw, /\r\nX-Forwarded-Proto: http\r\n/);
    assert.doesNotMatch(raw, /bad|https/);
    assert.doesNotMatch(response, forbidden);
    assert.match(response, /Set-Cookie: a\r\nSet-Cookie: b\r\n/);
    assert.equal(response.match(/^Connection: .+$/gim)?.join(), "Connection: close");
    assert.equal(response.includes("Content-Encoding: gzip"), !!chain);
    assert.equal(response.slice(response.indexOf("\r\n\r\n") + 4), chain ? zipped.toString("latin1") : "abc");
  }
});

test("AC1 HEAD, 204 and 304 do not wait for body or break the next request", { timeout }, async t => {
  for (const [method, status, cl] of [["HEAD", 200, "99"], ["HEAD", 200, ""], ["GET", 204, "99"], ["GET", 304, "99"]] as const) {
    const length = cl ? "Content-Length: " + cl + "\r\n" : "";
    const upstream = await listen(t, mock(socket => socket.write("HTTP/1.1 " + status + " OK\r\n" + length + "\r\n")));
    const { wire } = await proxy(t, upstream.port);
    const response = await wire(method + " /api HTTP/1.1\r\nHost: local\r\n\r\n" + get.replace("/api", "/"));
    assert.equal(response, "HTTP/1.1 " + status + " OK\r\n" + (status === 204 ? "" : length) +
      "\r\nHTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nhello world.\n");
  }
});

test("AC4 errors before dispatch, refusal, malformed headers and absolute timeout", { timeout }, async t => {
  const server = mock(() => {});
  const upstream = await listen(t, server);
  const { wire } = await proxy(t, upstream.port, false, 100);
  for (const [line, status] of [["Expect: 100-continue", 417], ["Transfer-Encoding: gzip, chunked", 501],
    ["Content-Length: 1\r\nTransfer-Encoding: chunked", 400], ["X: " + "a".repeat(8192), 413],
    ["X: " + "a".repeat(8110), 413]] as const) {
    const result = await wire("POST /api HTTP/1.1\r\nHost: a\r\n" + line + "\r\n\r\n");
    assert(result.startsWith("HTTP/1.1 " + status + " "), result);
  }
  assert.equal(upstream.connections(), 0);
  assert.match(await wire(get), /^HTTP\/1.1 504 Gateway Timeout/);
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.match(await wire(get), /^HTTP\/1.1 502 Bad Gateway/);
  const invalid = await listen(t, mock(socket => socket.end("HTTP/1.1 bad\r\n\r\n")));
  assert.match(await (await proxy(t, invalid.port)).wire(get), /^HTTP\/1.1 502 Bad Gateway/);
});

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 1000) {
  const deadline = performance.now() + ms;
  while (!check()) {
    assert(performance.now() < deadline, "condition did not settle");
    await delay(5);
  }
}

test("AC4 reset during download, upload and header wait frees every upstream", { timeout }, async t => {
  for (const phase of ["download", "upload", "header"]) {
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const upstream = await listen(t, mock(socket => {
      if (phase === "download") {
        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 67108864\r\n\r\n");
        const block = Buffer.alloc(8192);
        const timer = setInterval(() => socket.write(block), 10);
        socket.once("close", () => clearInterval(timer));
      }
      ready();
    }));
    const { connect, server } = await proxy(t, upstream.port, false, 5000);
    const client = connect();
    client.on("error", () => {});
    client.write(phase === "upload" ? "POST /api HTTP/1.1\r\nHost: a\r\nContent-Length: 20000\r\n\r\nX" : get);
    await started;
    if (phase === "download") {
      let bytes = 0;
      client.on("data", data => { bytes += data.length; });
      await until(() => bytes >= 8192 + 45);
    }
    const reset = performance.now();
    client.resetAndDestroy();
    await until(() => !upstream.sockets.size);
    const elapsed = performance.now() - reset;
    assert(elapsed <= 1000);
    t.diagnostic(phase + " reset to upstream close ms " + elapsed.toFixed(1));
    await until(() => !server.stats().activeRequests && !server.stats().connections);
    assert.equal(upstream.connections(), 1);
  }
});

test("AC4 upload limits, idle timeouts, gateway errors before and after commit", { timeout }, async t => {
  const upstream = await listen(t, mock(() => {}));
  const { wire } = await proxy(t, upstream.port, false, 1500, { maxBodyBytes: 3, bodyIdleTimeoutMs: 100 });
  const post = "POST /api HTTP/1.1\r\nHost: a\r\n";
  assert.match(await wire(post + "Content-Length: 4\r\n\r\n"), /^HTTP\/1.1 413 /);
  assert.equal(upstream.connections(), 0);
  assert.match(await wire(post + "Transfer-Encoding: chunked\r\n\r\n1\r\na\r\n3\r\n"), /^HTTP\/1.1 413 /);
  assert.match(await wire(post + "Content-Length: 2\r\n\r\na"), /^HTTP\/1.1 408 /);
  await until(() => !upstream.sockets.size);
  const chunked = "Transfer-Encoding: chunked\r\n\r\n";
  for (const [line, status] of [[chunked + "z\r\n", 502], [chunked + "1\r\na\r\nz\r\n", 200],
    ["Content-Length: 10\r\n\r\na", 200]] as const) {
    const backend = await listen(t, mock(socket => socket.end("HTTP/1.1 200 OK\r\n" + line)));
    const handler = await proxy(t, backend.port);
    const response = await handler.wire("GET /api HTTP/1.1\r\nHost: a\r\n\r\n" + get);
    assert.deepEqual(response.match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 " + status]);
    if (status === 200) assert.match(response, /a(?:\r\n)?$/);
    assert.equal(backend.connections(), 1);
  }
});

test("AC4 grace deadline wakes blocked upstream and cleans sessions", { timeout }, async t => {
  const upstream = await listen(t, mock(socket => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nx")));
  const { server, connect } = await proxy(t, upstream.port, false, 3000, { shutdownGraceMs: 50 });
  const client = connect();
  client.write(get);
  await new Promise(resolve => client.once("data", resolve));
  await server.shutdown();
  await until(() => !upstream.sockets.size);
  assert.equal(server.stats().connections, 0);
  assert.equal(server.stats().activeRequests, 0);
});

test("AC1 EOF response is reframed for HTTP/1.1 and close-delimited for HTTP/1.0", { timeout }, async t => {
  const backend = await listen(t, mock(socket => socket.end("HTTP/1.0 404 Missing\r\nConnection: close\r\n\r\nabc")));
  const { wire } = await proxy(t, backend.port);
  assert.equal(await wire(get), "HTTP/1.1 404 Missing\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n0\r\n\r\n");
  assert.equal(await wire("GET /api HTTP/1.0\r\n\r\n"), "HTTP/1.1 404 Missing\r\nConnection: close\r\n\r\nabc");
});

test("proxy validates configuration before listening", () => {
  const options = { pathPrefix: "/api", upstream: { id: "a", host, port: 8000 } };
  for (const changes of [{ host: "" }, { host: "a\r\nX: b" }, { port: 0 }, { port: 65536 }]) {
    assert.throws(() => createRouter({ ...options, upstream: { ...options.upstream, ...changes } }), RangeError);
  }
  for (const changes of [{ pathPrefix: "api" }, { connectTimeoutMs: 0 }, { responseHeaderTimeoutMs: 2 ** 31 }]) {
    assert.throws(() => createRouter({ ...options, ...changes }), RangeError);
  }
});

const MiB = 1024 * 1024;

async function transfer(t: TestContext, upload: boolean, size: number) {
  const block = Buffer.alloc(65536, 0xa5);
  const expected = Buffer.alloc(block.length, 0xa5);
  let sent = 0;
  let received = 0;
  let pausedAt = 0;
  let peak = 0;
  const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };

  async function produce(output: http.ClientRequest | http.ServerResponse) {
    while (sent < size) {
      block.writeUInt32BE(sent);
      await new Promise<void>((resolve, reject) => {
        output.write(block, (error?: Error | null) => error ? reject(error) : resolve());
      });
      sent += block.length;
      sample();
    }
    output.end();
  }

  async function consume(input: http.IncomingMessage) {
    assert.equal(input.headers["transfer-encoding"], "chunked");
    if (size >= 16 * MiB) {
      await until(() => sent > 0);
      do {
        pausedAt = sent;
        await delay(100);
      } while (sent !== pausedAt);
      assert(pausedAt < size, "paused consumer must stop producer");
    }
    for await (const bytes of input) {
      let start = 0;
      while (start < bytes.length) {
        const offset = received % expected.length;
        const count = Math.min(bytes.length - start, expected.length - offset);
        expected.writeUInt32BE(received - offset);
        assert(expected.subarray(offset, offset + count).equals(bytes.subarray(start, start + count)), "byte mismatch at " + received);
        received += count;
        start += count;
      }
      sample();
    }
    assert.equal(received, size);
  }

  let done!: () => void;
  let fail!: (error: unknown) => void;
  const serving = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
  const backend = await listen(t, http.createServer((req, res) => {
    res.on("error", fail);
    if (upload) consume(req).then(() => { res.end("ok"); done(); }, fail);
    else produce(res).then(done, fail);
  }));
  const { port } = await proxy(t, backend.port);
  const baseline = process.memoryUsage.rss();
  const timer = setInterval(sample, 10);
  let request!: http.ClientRequest;
  try {
    const response = new Promise<void>((resolve, reject) => {
      request = http.request({ host, port, method: upload ? "POST" : "GET", path: "/api", agent: false }, res => {
        if (res.statusCode !== 200) return reject(new Error("Proxy status " + res.statusCode));
        if (upload) {
          res.once("error", reject);
          res.once("end", resolve);
          res.resume();
        } else consume(res).then(resolve, reject);
      });
      request.once("error", reject);
    });
    await Promise.all([serving, response, upload ? produce(request) : request.end()]);
    assert.equal(sent, size);
    assert.equal(received, size);
    t.diagnostic([upload ? "upload" : "download", size, "pausedAt", pausedAt,
      "RSS start/peak/delta", baseline, peak, peak - baseline].join(" "));
    assert(peak - baseline < 64 * MiB, "RSS must grow by less than 64 MiB");
  } finally {
    clearInterval(timer);
    request.destroy();
  }
}

for (const upload of [true, false]) {
  test("AC3 " + (upload ? "upload" : "download") + " bounded streaming at 16 and 64 MiB", { timeout: 30_000 }, async t => {
    await transfer(t, upload, 4 * MiB);
    await transfer(t, upload, 16 * MiB);
    await transfer(t, upload, 64 * MiB);
  });
}

test("AC1 fragmented upload keeps payload and pipeline after dynamic hop removal", { timeout }, async t => {
  const seen: string[] = [];
  const upstream = await listen(t, http.createServer((req, res) => {
    seen.push(String(req.headers["x-forwarded-for"] ?? ""), req.headers["transfer-encoding"] ?? "");
    req.on("data", bytes => seen.push(bytes.toString()));
    req.on("end", () => {
      res.sendDate = false;
      res.writeHead(202, "Accepted", { Connection: "content-length", "Content-Length": 2 });
      res.end("ok");
    });
  }));
  const { connect } = await proxy(t, upstream.port);
  const client = connect();
  client.write("POST /api HTTP/1.1\r\nHost: local\r\nConnection: x-forwarded-for, transfer-encoding\r\n" +
    "X-Forwarded-For: forged\r\nTransfer-Encoding: chunked\r\n\r\n0");
  await until(() => seen.length === 2);
  client.write("3\r\nabc\r\n0\r\n\r\n" + get.replace("/api", "/"));
  let response = "";
  for await (const data of client) response += data.toString("latin1");
  assert.equal(response, "HTTP/1.1 202 Accepted\r\nContent-Length: 2\r\n\r\nok" +
    "HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nhello world.\n");
  assert.deepEqual(seen.slice(0, 2), [host, "chunked"]);
  assert.equal(seen.slice(2).join(""), "abc");
});

test("AC4 response limit includes regenerated framing before commit", { timeout }, async t => {
  const prefix = "HTTP/1.1 200 OK\r\nX: ";
  const added = "Transfer-Encoding: chunked\r\nConnection: close\r\n";
  for (const n of [8192 - added.length, 8192]) {
    const backend = await listen(t, mock(socket => socket.end(prefix + "x".repeat(n - prefix.length - 4) + "\r\n\r\nabc")));
    const { wire } = await proxy(t, backend.port);
    const result = await wire(get);
    assert(result.indexOf("\r\n\r\n") + 4 <= 8192);
    if (n === 8192) assert.match(result, /^HTTP\/1.1 502 Bad Gateway/);
    else {
      assert.equal(result.indexOf("\r\n\r\n") + 4, 8192);
      assert.match(result, /^HTTP\/1.1 200 OK/);
    }
    await until(() => !backend.sockets.size);
  }
});

test("AC4 stalled upload is bounded by write timeout or shutdown grace", { timeout }, async t => {
  for (const shutdown of [false, true]) {
    const backend = await listen(t, createServer({ pauseOnConnect: true, noDelay: true }));
    const { server, connect } = await proxy(t, backend.port, false, 5000,
      { shutdownGraceMs: 50, writeStallTimeoutMs: shutdown ? 5000 : 500 });
    const client = connect();
    client.on("error", () => {});
    const block = Buffer.alloc(65536);
    let sent = 0;
    function send() {
      if (client.destroyed || sent === 64 * MiB) return;
      client.write(block, error => {
        if (error) return;
        sent += block.length;
        send();
      });
    }
    client.write("POST /api HTTP/1.1\r\nHost: a\r\nContent-Length: 67108864\r\n\r\n");
    send();
    await until(() => backend.sockets.size === 1 && sent > 0);
    let before;
    do {
      before = sent;
      await delay(80);
    } while (sent !== before);
    assert(sent < 64 * MiB);
    const start = performance.now();
    if (shutdown) await server.shutdown();
    else client.resetAndDestroy();
    await until(() => !server.stats().activeRequests && !server.stats().connections, 1500);
    assert(performance.now() - start < (shutdown ? 1000 : 1500));
    for (const socket of backend.sockets) socket.resume();
    await until(() => !backend.sockets.size);
    t.diagnostic((shutdown ? "grace" : "reset") + " stalled upload cleanup ms " + (performance.now() - start).toFixed(1));
  }
});
