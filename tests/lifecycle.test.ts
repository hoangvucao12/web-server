import assert from "node:assert/strict";
import { createConnection, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { readerFromGenerator, readerFromMemory } from "../src/http/body.ts";
import { createHTTPServer } from "../src/http/server.ts";

const host = "127.0.0.1";
const get = "GET / HTTP/1.1\r\nHost: local\r\n\r\n";
const finalGet = get.replace("\r\n\r\n", "\r\nConnection: close\r\n\r\n");
const post = "POST / HTTP/1.1\r\nHost: local\r\n";
const timeout = 8000;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
type Options = NonNullable<Parameters<typeof createHTTPServer>[1]>;
type Handler = NonNullable<Parameters<typeof createHTTPServer>[0]>;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

async function until(check: () => boolean) {
  const deadline = performance.now() + 3500;
  while (!check()) {
    assert(performance.now() < deadline, "condition did not settle");
    await delay(5);
  }
}

async function listen(t: TestContext, options: Options, handler?: Handler) {
  const server = createHTTPServer(handler, options);
  await new Promise<void>(resolve => server.listen(0, host, resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const clients = new Set<Socket>();
  t.after(async () => {
    for (const client of clients) client.destroy();
    await server.shutdown();
  });
  return { server, connect() {
    const client = createConnection({ host, port: address.port, noDelay: true });
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.on("error", () => {});
    return client;
  } };
}

async function wire(socket: Socket) {
  let response = "";
  try {
    for await (const chunk of socket) {
      response += chunk.toString("latin1");
      assert(response.length < 65536);
    }
  } catch (cause) { throw new Error("Incomplete wire response " + JSON.stringify(response), { cause }); }
  return response;
}

function statuses(wire: string) {
  return Array.from(wire.matchAll(/HTTP\/1\.1 (\d{3}) /g), match => Number(match[1]));
}

function response(code = 200) {
  return { code, headers: [], body: readerFromMemory(Buffer.from("done")) };
}

const noTimeouts = { firstByte: 0, header: 0, body: 0, keepAlive: 0, write: 0 };

test("configuration rejects invalid limits and out-of-range timers at construction", () => {
  const values: Record<keyof Options, number> = {
    maxConnections: 0, maxRequestsPerConnection: 1.5, maxBodyBytes: Number.MAX_SAFE_INTEGER + 1,
    firstByteTimeoutMs: -1, headerTimeoutMs: Infinity, bodyIdleTimeoutMs: 0,
    keepAliveTimeoutMs: NaN, writeStallTimeoutMs: 2 ** 31, shutdownGraceMs: 0.25,
  };
  for (const [key, value] of Object.entries(values)) assert.throws(() => createHTTPServer(undefined, { [key]: value }), key);
});

test("admission rejects a third socket and releases the slot on close", { timeout }, async t => {
  let calls = 0;
  const { server, connect } = await listen(t, { maxConnections: 2 }, () => response(++calls === 1 ? 404 : 405));
  const a = connect();
  const b = connect();
  await until(() => server.stats().connections === 2);
  const snapshot = server.stats();
  const c = connect();
  const rejection = await wire(c);
  assert.deepEqual(statuses(rejection), [503]);
  assert.match(rejection, /\r\nConnection: close\r\n/i);
  assert.equal(rejection.split("\r\n\r\n")[1], "");
  assert.equal(calls, 0);
  a.destroy();
  await until(() => server.stats().connections === 1);
  for (const expected of [404, 405]) {
    const socket = connect();
    socket.write(finalGet);
    assert.deepEqual(statuses(await wire(socket)), [expected]);
    await until(() => server.stats().connections === 1);
  }
  b.destroy();
  await server.shutdown();
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 2,
    errors: 0, overloadRejected: 1, timeouts: noTimeouts });
  assert.equal(snapshot.connections, 2);
  assert.equal(snapshot.overloadRejected, 0);
});

test("a silent accept and an idle keep-alive expire without request errors", { timeout }, async t => {
  const { server, connect } = await listen(t, { firstByteTimeoutMs: 120, keepAliveTimeoutMs: 120 });
  const snapshot = server.stats();
  assert.equal(await wire(connect()), "");
  const socket = connect();
  socket.write(get);
  assert.deepEqual(statuses(await wire(socket)), [200]);
  await server.shutdown();
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 1, errors: 0,
    overloadRejected: 0, timeouts: { ...noTimeouts, firstByte: 1, keepAlive: 1 } });
  assert.deepEqual(snapshot.timeouts, noTimeouts);
});

test("header deadline is absolute across reads and checked even before its timer runs", { timeout }, async t => {
  for (const overdueData of [false, true]) {
    const { server, connect } = await listen(t, { headerTimeoutMs: 160 });
    const first = gate();
    server.once("connection", peer => {
      peer.once("data", () => {
        if (overdueData) {
          // Hold the final data event past its deadline before the timers phase can run.
          peer.prependOnceListener("data", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 220));
        }
        first.open();
      });
    });
    const socket = connect();
    socket.write("G");
    await first.wait;
    if (overdueData) socket.write(finalGet.slice(1));
    else {
      const timer = setInterval(() => socket.write("x"), 25);
      socket.once("close", () => clearInterval(timer));
      t.after(() => clearInterval(timer));
    }
    assert.deepEqual(statuses(await wire(socket)), [408]);
    await server.shutdown();
    assert.equal(server.stats().errors, 1);
    assert.deepEqual(server.stats().timeouts, { ...noTimeouts, header: 1 });
  }
});

test("buffered headers keep their arrival deadline through handlers and body drain", { timeout }, async t => {
  for (const mode of ["complete", "in time", "expired", "expired after drain", "expired after upload"] as const) {
    const started = gate();
    const pulled = gate();
    const finish = gate();
    let calls = 0;
    const { server, connect } = await listen(t, { headerTimeoutMs: 220, keepAliveTimeoutMs: 90 }, async (_req, body) => {
      if (++calls === 1) {
        started.open();
        if (mode === "expired after upload") assert.equal((await body.read()).toString(), "abc");
        pulled.open();
        await finish.wait;
      }
      return response();
    });
    t.after(finish.open);
    const socket = connect();
    const upload = post + "Content-Length: 3\r\n\r\n";
    if (mode === "expired after upload") socket.write(upload);
    else if (mode === "expired after drain") socket.write(upload + "abcG");
    else socket.write(get + (mode === "complete" ? finalGet : "G"));
    await started.wait;
    if (mode === "expired after upload") socket.write("abcG");
    await pulled.wait;
    if (mode !== "in time") await delay(310);
    if (mode !== "complete") socket.write(finalGet.slice(1));
    finish.open();
    assert.deepEqual(statuses(await wire(socket)), mode.startsWith("expired") ? [200, 408] : [200, 200]);
    await server.shutdown();
    assert.equal(calls, mode.startsWith("expired") ? 1 : 2);
    assert.equal(server.stats().timeouts.header, mode.startsWith("expired") ? 1 : 0);
    assert.equal(server.stats().timeouts.keepAlive, 0);
  }
});

test("body idle covers size, data, trailers and drain and counts one error per request", { timeout }, async t => {
  const { server, connect } = await listen(t, { bodyIdleTimeoutMs: 90 }, async (req, body) => {
    if (req.uri.toString() !== "/ignore") while ((await body.read()).length) {}
    return response();
  });
  for (const [request, status] of [
    [post + "Content-Length: 2\r\n\r\na", 408],
    [post + "Transfer-Encoding: chunked\r\n\r\n1", 408],
    [post + "Transfer-Encoding: chunked\r\n\r\n2\r\na", 408],
    [post + "Transfer-Encoding: chunked\r\n\r\n0\r\nX-T: ", 408],
    [post.replace(" / ", " /ignore ") + "Content-Length: 2\r\n\r\na", 200],
  ] as const) {
    const socket = connect();
    socket.write(request);
    assert.deepEqual(statuses(await wire(socket)), [status]);
  }
  await server.shutdown();
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 0, errors: 5,
    overloadRejected: 0, timeouts: { ...noTimeouts, body: 5 } });
});

test("handler and producer waits do not start body or write timers", { timeout }, async t => {
  const started = gate();
  const { server, connect } = await listen(t, { bodyIdleTimeoutMs: 60, writeStallTimeoutMs: 60 }, async (_req, body) => {
    started.open();
    await delay(150);
    const bytes = await body.read();
    return { code: 200, headers: [], body: readerFromGenerator((async function* () {
      await delay(150);
      yield bytes;
    })()) };
  });
  const socket = connect();
  socket.write(post + "Connection: close\r\nContent-Length: 2\r\n\r\n");
  await started.wait;
  socket.write("ab");
  const received = await wire(socket);
  assert.deepEqual(statuses(received), [200]);
  assert.match(received, /2\r\nab\r\n0\r\n\r\n$/);
  await server.shutdown();
  assert.deepEqual(server.stats().timeouts, noTimeouts);
});

test("request budget closes response N and drops N+1 already in the buffer", { timeout }, async t => {
  let calls = 0;
  const { server, connect } = await listen(t, { maxRequestsPerConnection: 2 }, () => { calls++; return response(); });
  const socket = connect();
  socket.write(get.repeat(3));
  const [first, second, third] = (await wire(socket)).split("HTTP/1.1 200 OK").slice(1);
  assert(first && second);
  assert.doesNotMatch(first, /Connection: close/i);
  assert.match(second, /Connection: close/i);
  assert.equal(third, undefined);
  assert.equal(calls, 2);
  await server.shutdown();
  assert.equal(server.stats().completedRequests, 2);
});

test("request and header errors stay local; idle reset and EOF release only their slot", { timeout }, async t => {
  const pulling = gate();
  const { server, connect } = await listen(t, { maxBodyBytes: 3, bodyIdleTimeoutMs: 400 }, async (req, body) => {
    switch (req.uri.toString()) {
      case "/reset": pulling.open(); await body.read(); break;
      case "/throw": throw new Error("handler failed");
      case "/cleanup": return { ...response(), body: { ...response().body, async close() { throw new Error("close failed"); } } };
    }
    return response();
  });
  const eof = connect();
  eof.end();
  assert.equal(await wire(eof), "");
  const idle = connect();
  await until(() => server.stats().connections === 1);
  idle.resetAndDestroy();
  await until(() => server.stats().connections === 0);
  assert.equal(server.stats().errors, 0);
  for (const [index, [input, status]] of ([
    ["G", 400], [post + "Content-Length: 4\r\n\r\n", 413],
    [get.replace(" / ", " /throw "), 500], [get.replace(" / ", " /cleanup "), 200],
  ] as const).entries()) {
    const socket = connect();
    socket.end(input);
    assert.deepEqual(statuses(await wire(socket)), [status]);
    await until(() => server.stats().connections === 0);
    assert.equal(server.stats().errors, index + 1);
    assert.equal(server.stats().completedRequests, 0);
  }
  const active = connect();
  active.write(post.replace(" / ", " /reset ") + "Content-Length: 1\r\n\r\n");
  await pulling.wait;
  assert.equal(server.stats().activeRequests, 1);
  active.resetAndDestroy();
  await until(() => server.stats().connections === 0 && server.stats().activeRequests === 0);
  const last = connect();
  last.write(finalGet);
  assert.deepEqual(statuses(await wire(last)), [200]);
  await server.shutdown();
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 1, errors: 5,
    overloadRejected: 0, timeouts: noTimeouts });
});

test("shutdown finishes active requests, closes idle sockets, and skips buffered dispatch", { timeout }, async t => {
  const started = gate();
  const finish = gate();
  let calls = 0;
  const { server, connect } = await listen(t, { shutdownGraceMs: 1500 }, async () => {
    calls++;
    started.open();
    await finish.wait;
    return response();
  });
  const idle = connect();
  const partial = connect();
  partial.write("G");
  const idleWire = wire(idle);
  const partialWire = wire(partial);
  const active = connect();
  active.write(get.repeat(2));
  await started.wait;
  const stopped = server.shutdown();
  assert.equal(server.shutdown(), stopped);
  try {
    assert.equal(server.listening, false);
    const refused = connect();
    assert.deepEqual(await new Promise(resolve => refused.once("error", (e: NodeJS.ErrnoException) => resolve(e.code))), "ECONNREFUSED");
    assert.deepEqual(await Promise.all([idleWire, partialWire]), ["", ""]);
    assert.equal(server.stats().activeRequests, 1);
  } finally { finish.open(); }
  const output = await wire(active);
  assert.deepEqual(statuses(output), [200]);
  assert.match(output, /\r\nConnection: close\r\n/i);
  await stopped;
  assert.equal(calls, 1);
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 1, errors: 0,
    overloadRejected: 0, timeouts: noTimeouts });
});

test("shutdown changes headers while gzip waits for its first source chunk", { timeout }, async t => {
  const pulling = gate();
  const finish = gate();
  let closed = 0;
  const { server, connect } = await listen(t, { shutdownGraceMs: 1500 }, () => ({
    code: 200, headers: [Buffer.from("Content-Type: text/plain")], body: readerFromGenerator((async function* () {
      try { pulling.open(); await finish.wait; yield Buffer.from("compressed"); } finally { closed++; }
    })()),
  }));
  const socket = connect();
  socket.write(get.replace("\r\n\r\n", "\r\nAccept-Encoding: gzip\r\n\r\n"));
  await pulling.wait;
  const stopped = server.shutdown();
  finish.open();
  const output = await wire(socket);
  assert.deepEqual(statuses(output), [200]);
  assert.match(output, /\r\nConnection: close\r\n/i);
  assert.match(output, /\r\nContent-Encoding: gzip\r\n/i);
  assert(output.endsWith("0\r\n\r\n"));
  await stopped;
  assert.equal(closed, 1);
  assert.equal(server.stats().completedRequests, 1);
});

test("shutdown keeps active uploads readable and stops a drain used only for keep-alive", { timeout }, async t => {
  for (const ignore of [false, true]) {
    const started = gate();
    const { server, connect } = await listen(t, { shutdownGraceMs: 1500 }, async (_req, body) => {
      started.open();
      if (!ignore) assert.equal((await body.read()).toString(), "abc");
      return response();
    });
    const socket = connect();
    socket.write(post + "Content-Length: 3\r\n\r\n");
    await started.wait;
    let output = "";
    if (ignore) {
      await new Promise<void>(resolve => socket.on("data", (bytes: Buffer) => {
        output += bytes.toString();
        if (output.endsWith("done")) { socket.pause(); resolve(); }
      }));
      socket.removeAllListeners("data");
    }
    const before = performance.now();
    const stopped = server.shutdown();
    if (!ignore) socket.write("abc");
    output += await wire(socket);
    await stopped;
    assert.deepEqual(statuses(output), [200]);
    assert(output.endsWith("done"));
    assert(performance.now() - before < 1200);
    assert.equal(server.stats().completedRequests, 1);
    assert.equal(server.stats().errors, 0);
  }
});

test("overload holds at most 16 refusal writes and returns their budget after 250 ms", { timeout }, async t => {
  const { server, connect } = await listen(t, { maxConnections: 1 });
  const accepted = connect();
  await until(() => server.stats().connections === 1);
  let writes = 0;
  const held = new Set<Socket>();
  function holdWrite(socket: Socket) {
    // A tiny 503 normally fits in loopback buffers; hold its OS write callback.
    t.mock.method(socket, "_write", () => {
      writes++;
      held.add(socket);
      socket.once("close", () => held.delete(socket));
    });
  }
  server.prependListener("connection", holdWrite);
  const start = performance.now();
  const clients = Array.from({ length: 17 }, () => wire(connect()));
  await until(() => server.stats().overloadRejected === 17);
  assert.equal(held.size, 16);
  assert.equal(writes, 16);
  assert.deepEqual(await Promise.all(clients), Array(17).fill(""));
  assert(performance.now() - start < 1500, "stalled refusals exceeded their bounded write window");
  await until(() => held.size === 0);
  server.off("connection", holdWrite);
  assert.deepEqual(statuses(await wire(connect())), [503]);
  accepted.destroy();
  await server.shutdown();
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 0,
    errors: 0, overloadRejected: 18, timeouts: noTimeouts });
});

test("a stopped reader stalls and is closed; a progressing reader receives the complete body", { timeout }, async t => {
  const block = Buffer.alloc(64 * 1024, 97);
  const size = 64 * 1024 * 1024;
  let closed = 0;
  const { server, connect } = await listen(t, { writeStallTimeoutMs: 320 }, () => ({
    code: 200, headers: [], body: {
      length: size, async read() { return block; }, async close() { closed++; },
    },
  }));
  const stalled = connect();
  stalled.write(finalGet);
  await until(() => server.stats().timeouts.write === 1 && server.stats().connections === 0);
  assert.equal(closed, 1);
  stalled.destroy();
  const receiving = connect();
  receiving.write(finalGet);
  let total = 0;
  let header = "";
  let headerLength = 0;
  let lastPause = 0;
  for await (const chunk of receiving) {
    total += chunk.length;
    if (!headerLength) {
      header += chunk.toString("latin1");
      const end = header.indexOf("\r\n\r\n");
      if (end >= 0) headerLength = end + 4;
    }
    if (total - lastPause >= 1024 * 1024) { lastPause = total; await delay(8); }
  }
  assert.match(header, /^HTTP\/1.1 200 OK\r\n/);
  assert.match(header, /Content-Length: 67108864\r\n/);
  assert.equal(total - headerLength, size);
  await server.shutdown();
  assert.equal(closed, 2);
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 1, errors: 1,
    overloadRejected: 0, timeouts: { ...noTimeouts, write: 1 } });
});

test("shutdown grace aborts a streaming producer after commit and waits for its finally", { timeout }, async t => {
  const waiting = gate();
  let cleaned = false;
  const { server, connect } = await listen(t, { shutdownGraceMs: 90 }, (_req, _body, signal) => {
    assert(signal);
    return { code: 200, headers: [], body: readerFromGenerator((async function* () {
      try {
        yield Buffer.from("one");
        const aborted = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        waiting.open();
        await aborted;
      } finally { await delay(30); cleaned = true; }
    })()) };
  });
  const socket = connect();
  socket.write(get.repeat(2));
  const received = wire(socket);
  await waiting.wait;
  await server.shutdown();
  const output = await received;
  assert.match(output, /3\r\none\r\n$/);
  assert.deepEqual(statuses(output), [200]);
  assert.equal(cleaned, true);
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 0, errors: 1,
    overloadRejected: 0, timeouts: noTimeouts });
});

test("a handler returning after the grace deadline still transfers ownership of its reader", { timeout }, async t => {
  const started = gate();
  const closing = gate();
  const finish = gate();
  let closed = 0;
  const { server, connect } = await listen(t, { shutdownGraceMs: 80 }, async (_req, _body, signal) => {
    assert(signal);
    const aborted = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    started.open();
    await aborted;
    await delay(15);
    return { ...response(), body: { ...response().body, async close() {
      closing.open();
      await finish.wait;
      closed++;
    } } };
  });
  const socket = connect();
  socket.write(get);
  const received = wire(socket);
  await started.wait;
  const stopped = server.shutdown();
  let done = false;
  void stopped.then(() => { done = true; });
  try {
    await closing.wait;
    assert.equal(server.stats().activeRequests, 1);
    assert.equal(done, false);
  } finally { finish.open(); }
  await stopped;
  assert.equal(await received, "");
  assert.equal(closed, 1);
  assert.deepEqual(server.stats(), { connections: 0, activeRequests: 0, completedRequests: 0, errors: 1,
    overloadRejected: 0, timeouts: noTimeouts });
});
