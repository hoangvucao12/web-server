import assert from "node:assert/strict";
import { createConnection, createServer, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { bufPush, cutMessage, type DynBuf } from "../src/core/buffer.ts";
import { soConnect, soInit, soRead, soWrite, withTimeout, type TCPConn } from "../src/core/tcp.ts";

const loopback = "127.0.0.1";
const timeout = 10_000;

async function listen(t: TestContext, accept: (socket: Socket) => void) {
  const sockets = new Map<Socket, Promise<void>>();
  function track(socket: Socket) {
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    sockets.set(socket, closed);
    socket.once("close", () => sockets.delete(socket));
  }

  const server = createServer({ pauseOnConnect: true, noDelay: true }, (socket) => {
    track(socket);
    accept(socket);
  });
  t.after(async () => {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    const closing = [...sockets].map(([socket, closed]) => {
      socket.destroy();
      return closed;
    });
    await Promise.all([stopped, ...closing]);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert(address && typeof address !== "string");

  return async () => {
    const socket = createConnection({ port: address.port, host: loopback, noDelay: true });
    const conn = soInit(socket);
    track(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve();
      });
    });
    return conn;
  };
}

async function pair(t: TestContext) {
  let accept!: (socket: Socket) => void;
  const accepted = new Promise<Socket>((resolve) => { accept = resolve; });
  const connect = await listen(t, accept);
  const client = await connect();
  return { client, peer: soInit(await accepted) };
}

function closed(socket: Socket) {
  return new Promise<void>((resolve) => socket.once("close", resolve));
}

test("pauses between reads and rejects a concurrent reader", { timeout }, async (t) => {
  const { client, peer } = await pair(t);
  assert.equal(peer.socket.isPaused(), true);
  const pending = soRead(peer);
  await assert.rejects(soRead(peer), { code: "ERR_ASSERTION" });

  await soWrite(client, Buffer.from("a"));
  assert.deepEqual(await pending, Buffer.from("a"));
  assert.equal(peer.socket.isPaused(), true);
  await soWrite(client, Buffer.from("b"));
  assert.deepEqual(await soRead(peer), Buffer.from("b"));
});

test("returns empty buffers after EOF arrived before the first read", { timeout }, async (t) => {
  const { client, peer } = await pair(t);
  const ended = new Promise<void>((resolve) => peer.socket.once("end", resolve));
  const peerClosed = closed(peer.socket);
  peer.socket.resume();
  client.socket.end();
  await ended;
  assert.deepEqual(await soRead(peer), Buffer.alloc(0));
  await peerClosed;
  assert.deepEqual(await soRead(peer), Buffer.alloc(0));
});

test("remembers errors that arrived before the first read", { timeout }, async (t) => {
  const { peer } = await pair(t);
  const failure = new Error("synthetic socket error");
  const peerClosed = closed(peer.socket);
  peer.socket.destroy(failure);
  await peerClosed;
  await assert.rejects(soRead(peer), (error) => error === failure);
  await assert.rejects(soWrite(peer, Buffer.from("x")), (error) => error === failure);
});

test("settles a pending read if the socket closes without EOF", { timeout }, async (t) => {
  const { peer } = await pair(t);
  const peerClosed = closed(peer.socket);
  const rejected = assert.rejects(soRead(peer), /closed/i);
  peer.socket.destroy();
  await Promise.all([rejected, peerClosed]);
  assert.equal(peer.reader, null);
});

test("rejects a pending read when the peer resets the connection", { timeout }, async (t) => {
  const { client, peer } = await pair(t);
  const peerClosed = closed(peer.socket);
  const rejected = assert.rejects(soRead(peer), { code: "ECONNRESET" });
  client.socket.resetAndDestroy();
  await Promise.all([rejected, peerClosed]);
  assert.equal(peer.reader, null);
});

test("echoes for five simultaneous clients while one is idle", { timeout }, async (t) => {
  async function echo(socket: Socket) {
    try {
      const conn = soInit(socket);
      for (let chunk = await soRead(conn); chunk.length > 0; chunk = await soRead(conn)) {
        await soWrite(conn, chunk);
      }
      return null;
    } catch (error) {
      return error;
    } finally {
      socket.destroy();
    }
  }

  const sessions: Promise<unknown>[] = [];
  const connect = await listen(t, (socket) => sessions.push(echo(socket)));
  const clients = await Promise.all(Array.from({ length: 5 }, () => connect()));
  const [idle, ...active] = clients;
  assert(idle);
  async function exchange(conn: TCPConn, data: string) {
    const expected = Buffer.from(data);
    await soWrite(conn, expected);
    const chunks: Buffer[] = [];
    let size = 0;
    while (size < expected.length) {
      const chunk = await soRead(conn);
      assert(chunk.length > 0);
      size += chunk.length;
      chunks.push(chunk);
    }
    assert.deepEqual(Buffer.concat(chunks), expected);
  }
  await Promise.all(active.map((conn, i) => exchange(conn, `client-${i}`)));
  await exchange(idle, "idle client");
  await Promise.all(clients.map(async (conn) => {
    const done = closed(conn.socket);
    conn.socket.end();
    assert.deepEqual(await soRead(conn), Buffer.alloc(0));
    await done;
  }));
  assert.deepEqual(await Promise.all(sessions), [null, null, null, null, null]);
});

async function waitForStall(socket: Socket, progress: () => number) {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const before = progress();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    if (before === progress() && socket.writableNeedDrain && socket.writableLength > 0) {
      return;
    }
  }
  assert.fail("write did not stall with the receiving socket paused");
}

test("bounds the write queue while the client is paused and resumes without loss", { timeout }, async (t) => {
  const { client, peer } = await pair(t);
  const size = 256 * 1024;
  const count = 256;
  const chunks = [Buffer.alloc(size, 0x61), Buffer.alloc(size, 0x7a)] as const;
  const rss = process.memoryUsage.rss();
  const baseline = peer.socket.listenerCount("error");
  let sent = 0;
  const send = async () => {
    while (sent < count) {
      await soWrite(peer, chunks[sent % 2 === 0 ? 0 : 1]);
      sent++;
    }
    peer.socket.end();
  };
  const transferred = send();
  void transferred.catch(() => {}); // Cleanup can terminate the write before the test joins it.

  assert.equal(client.socket.isPaused(), true);
  await waitForStall(peer.socket, () => sent);
  assert(sent < count);
  assert(peer.socket.writableLength <= 64 * 1024);
  const rssGrowth = process.memoryUsage.rss() - rss;
  t.diagnostic(`Paused after ${sent * size} bytes, queued ${peer.socket.writableLength} bytes, RSS delta ${rssGrowth} bytes`);
  assert(rssGrowth < 32 * 1024 * 1024);

  let received = 0;
  for (let data = await soRead(client); data.length > 0; data = await soRead(client)) {
    while (data.length > 0) {
      const offset = received % size;
      const compared = Math.min(data.length, size - offset);
      const expected = chunks[Math.floor(received / size) % 2 === 0 ? 0 : 1];
      assert(data.subarray(0, compared).equals(expected.subarray(offset, offset + compared)));
      received += compared;
      data = data.subarray(compared);
    }
  }
  await transferred;
  assert.equal(received, count * size);
  assert.equal(peer.socket.listenerCount("error"), baseline);
  assert.equal(peer.socket.listenerCount("drain"), 0);
});

test("callback and drain each renew a stalled write budget before the next slice", { timeout }, async t => {
  const { peer } = await pair(t);
  peer.writeStallTimeoutMs = 400;
  const sizes: number[] = [];
  t.mock.method(peer.socket, "write", (part: Buffer, done: () => void) => {
    sizes.push(part.length);
    const drain = () => peer.socket.emit("drain");
    const callbackFirst = sizes.length === 1;
    setTimeout(callbackFirst ? done : drain, 240);
    setTimeout(callbackFirst ? drain : done, 480);
    return false;
  });
  await soWrite(peer, Buffer.alloc(65537));
  assert.deepEqual(sizes, [65536, 1]);
  assert.equal(peer.socket.listenerCount("drain"), 0);
});

test("rejects a backpressured write when the client resets", { timeout }, async (t) => {
  const { client, peer } = await pair(t);
  const peerClosed = closed(peer.socket);
  const baseline = peer.socket.listenerCount("error");
  const chunk = Buffer.alloc(256 * 1024);
  let pending: Promise<void> | undefined;
  let sent = 0;
  async function send() {
    for (; sent < 256; sent++) {
      pending = soWrite(peer, chunk);
      await pending;
    }
  }
  const rejected = assert.rejects(send());
  void rejected.catch(() => {});
  await waitForStall(peer.socket, () => sent);
  assert(pending);
  const pendingRejected = assert.rejects(pending);
  client.socket.resetAndDestroy();
  await Promise.all([rejected, pendingRejected, peerClosed]);
  assert.equal(peer.socket.listenerCount("error"), baseline);
  assert.equal(peer.socket.listenerCount("drain"), 0);
});

test("echoes a line sent one byte at a time", { timeout }, async (t) => {
  const client = await (await listenLines(t))();
  for (const byte of Buffer.from("hello\n")) {
    await soWrite(client, Buffer.from([byte]));
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }

  const expected = Buffer.from("Echo: hello\n");
  const chunks: Buffer[] = [];
  let received = 0;
  while (received < expected.length) {
    const chunk = await soRead(client);
    assert(chunk.length > 0);
    chunks.push(chunk);
    received += chunk.length;
  }
  assert.deepEqual(Buffer.concat(chunks), expected);
  client.socket.end();
  assert.deepEqual(await readToEOF(client), Buffer.alloc(0));
});

test("drains a pipelined write in order and closes after quit", { timeout }, async (t) => {
  const client = await (await listenLines(t))();
  await soWrite(client, Buffer.from("msg1\nmsg2\nquit\n"));
  assert.deepEqual(await readToEOF(client), Buffer.from("Echo: msg1\nEcho: msg2\nBye.\n"));
});

test("preserves empty and binary lines and stops at quit", { timeout }, async (t) => {
  const client = await (await listenLines(t))();
  const binaryLine = Buffer.from([0xff, 0x00, 0x0a]);
  await soWrite(client, Buffer.concat([Buffer.from("\n"), binaryLine, Buffer.from("quit\nignored\n")]));
  assert.deepEqual(
    await readToEOF(client),
    Buffer.concat([Buffer.from("Echo: \nEcho: "), binaryLine, Buffer.from("Bye.\n")]),
  );
});

test("discards an unfinished line at EOF", { timeout }, async (t) => {
  const client = await (await listenLines(t))();
  await soWrite(client, Buffer.from("ok\npartial"));
  client.socket.end();
  assert.deepEqual(await readToEOF(client), Buffer.from("Echo: ok\n"));
});

test("accepts a line of exactly 64 KiB including LF and processes the following line", { timeout }, async (t) => {
  const client = await (await listenLines(t))();
  const line = Buffer.alloc(64 * 1024, 0x78);
  line[line.length - 1] = 0x0a;
  await soWrite(client, Buffer.concat([line, Buffer.from("quit\n")]));
  assert.deepEqual(
    await readToEOF(client),
    Buffer.concat([Buffer.from("Echo: "), line, Buffer.from("Bye.\n")]),
  );
});

test("closes an unterminated line with no room for LF", { timeout }, async (t) => {
  const client = await (await listenLines(t))();
  await soWrite(client, Buffer.alloc(64 * 1024, 0x78));
  assert.deepEqual(await readToEOF(client), Buffer.alloc(0));
});

async function listenLines(t: TestContext) {
  const sessions: Promise<void>[] = [];
  const connect = await listen(t, (socket) => {
    const session = serveLines(soInit(socket));
    void session.catch(() => {});
    sessions.push(session);
  });
  t.after(async () => { await Promise.all(sessions); });
  return connect;
}

async function readToEOF(conn: TCPConn): Promise<Buffer> {
  const done = conn.socket.destroyed ? Promise.resolve() : closed(conn.socket);
  const chunks: Buffer[] = [];
  for (let chunk = await soRead(conn); chunk.length > 0; chunk = await soRead(conn)) {
    chunks.push(chunk);
  }
  await done;
  return Buffer.concat(chunks);
}

const maxLineLength = 64 * 1024;
const echoPrefix = Buffer.from("Echo: ");
const quit = Buffer.from("quit\n");
const bye = Buffer.from("Bye.\n");

async function serveLines(conn: TCPConn): Promise<void> {
  const buf: DynBuf = { data: Buffer.alloc(0), offset: 0, length: 0 };
  let scanned = 0;
  try {
    while (true) {
      const message = cutMessage(buf, scanned);
      if (message !== null) {
        if (message.length > maxLineLength) return;
        if (message.equals(quit)) {
          await soWrite(conn, bye);
          return;
        }
        await soWrite(conn, echoPrefix);
        await soWrite(conn, message);
        scanned = 0;
        continue;
      }
      if (buf.length >= maxLineLength) return;
      scanned = buf.length;
      const chunk = await soRead(conn);
      if (chunk.length === 0) return;
      bufPush(buf, chunk);
    }
  } finally {
    conn.socket.destroy();
  }
}

test("outbound connection starts paused and cleans up connect, abort and refusal", { timeout }, async t => {
  const server = createServer({ pauseOnConnect: true, noDelay: true }, socket => {
    socket.on("error", () => {});
    socket.end("first", () => socket.destroy());
  });
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.listen(0, loopback, resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const connect = (signal?: AbortSignal) => soConnect(loopback, address.port, 1000, signal);
  const conn = await connect();
  try {
    assert(conn.socket.isPaused());
    assert.equal(conn.socket.listenerCount("connect"), 0);
    assert.equal((await soRead(conn)).toString(), "first");
  } finally { conn.socket.destroy(); }
  const controller = new AbortController();
  const pending = connect(controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(connect(controller.signal), { name: "AbortError" });
  await new Promise<void>(resolve => server.close(() => resolve()));
  await assert.rejects(connect(), { kind: "CONNECT_FAILED", retryable: true });
});

test("timeout cancels once and observes late completion", { timeout }, async () => {
  let cancelled = 0;
  let reject!: (cause: Error) => void;
  const task = new Promise<void>((_, fail) => { reject = fail; });
  await assert.rejects(withTimeout(() => task, 25, () => {
    cancelled++;
    reject(new Error("closed"));
  }), { kind: "TIMEOUT" });
  assert.equal(await withTimeout(async () => 42, 100, () => cancelled++), 42);
  assert.equal(cancelled, 1);
});

test("an expired deadline wins over a late I/O rejection before timers run", async () => {
  await assert.rejects(withTimeout(async () => {
    const until = performance.now() + 8;
    while (performance.now() < until) {}
    throw new Error("late failure");
  }, 2, () => {}), { kind: "TIMEOUT" });
});
