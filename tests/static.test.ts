import assert from "node:assert/strict";
import fs, { type FileHandle } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { createGunzip } from "node:zlib";
import { readerFromStaticFile, serveStatic } from "../src/features/static.ts";
import { createHTTPServer } from "../src/http/server.ts";

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.resolve(".static-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "public");
  await fs.mkdir(root);
  return root;
}

async function listen(t: TestContext, root?: string | Parameters<typeof createHTTPServer>[0]) {
  const server = createHTTPServer(typeof root === "string" ? req => serveStatic(req, root) : root);
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  }));
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

function get(port: number, uri: string, method = "GET", encoding?: string) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const headers = encoding === undefined ? {} : { "Accept-Encoding": encoding };
    request({ host: "127.0.0.1", port, path: uri, method, headers, agent: false }, resolve)
      .on("error", reject).end();
  });
}

async function content(res: Readable): Promise<Buffer<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("GET returns matching SHA-256, Content-Length and MIME for static files", async t => {
  const root = await fixture(t);
  const port = await listen(t, root);
  const binary = Buffer.alloc(3 * 1024 * 1024 + 17);
  for (let i = 0; i < binary.length; i++) binary[i] = (i + (i >>> 16)) & 255;
  for (const [name, type, bytes] of [
    ["index.html", "text/html", Buffer.from("<p>Xin chào</p>")],
    ["a b.JSON", "application/json", Buffer.from('{"ok":true}')],
    ["large.bin", "application/octet-stream", binary],
    ["empty.txt", "text/plain", Buffer.alloc(0)],
    ["test.css", "text/css", Buffer.from("p{}")],
    ["test.js", "application/javascript", Buffer.from("let a")],
    ["test.svg", "image/svg+xml", Buffer.from("<svg/>")],
    ["test.png", "image/png", Buffer.from([137, 80])],
    ["test.jpg", "image/jpeg", Buffer.from([255, 216])],
    ["test.wasm", "application/wasm", Buffer.from([0, 97])],
  ] as const) {
    await fs.writeFile(path.join(root, name), bytes);
    const res = await get(port, "/static/" + encodeURIComponent(name) + "?ignored=%");
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], type);
    assert.equal(res.headers["content-length"], String(bytes.length));
    const actual = await content(res);
    assert.equal(actual.length, bytes.length);
    assert.deepEqual(await crypto.subtle.digest("SHA-256", actual), await crypto.subtle.digest("SHA-256", bytes));
  }
  const index = await get(port, "/static/");
  assert.equal((await content(index)).toString(), "<p>Xin chào</p>");
  await fs.mkdir(path.join(root, "empty"));
  const missing = await get(port, "/static/empty/");
  assert.equal(missing.statusCode, 404);
  assert.equal((await content(missing)).length, 0);
});

test("default route sends only headers for HEAD before a pipelined GET", { timeout: 5000 }, async t => {
  const port = await listen(t);
  const file = await fs.readFile("public/index.html");
  const socket = createConnection({ port, host: "127.0.0.1" });
  try {
    socket.write("HEAD /static/index.html HTTP/1.1\r\nHost: local\r\nAccept-Encoding: gzip\r\n\r\n" +
      "GET /static/ HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n");
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    const header = "HTTP/1.1 200 OK\r\nContent-Length: " + file.length + "\r\nContent-Type: text/html\r\nVary: Accept-Encoding\r\n";
    assert.deepEqual(Buffer.concat(chunks), Buffer.concat([
      Buffer.from(header + "\r\n" + header + "Connection: close\r\n\r\n"), file,
    ]));
  } finally {
    socket.destroy();
  }
});

test("static paths stay inside public including directory links and index lookup", async t => {
  const root = await fixture(t);
  const outside = root + "-other";
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "index.html"), "private");
  await fs.symlink(outside, path.join(root, "link"), "junction");
  await fs.mkdir(path.join(root, "nested"));
  await fs.symlink(outside, path.join(root, "nested", "index.html"), "junction");
  const port = await listen(t, root);
  for (const [name, status] of [
    ["../public-other/index.html", 403], ["%2e%2e/public-other/index.html", 403],
    ["..%5cpublic-other%5cindex.html", 403], ["%2fpublic-other/index.html", 403],
    ["C%3a/index.html", 403], ["link/index.html", 403], ["link/", 403], ["nested/", 403],
    ["bad%00path", 400], ["bad%", 400], ["%ff", 400], ["missing", 404],
  ] as const) {
    const res = await get(port, "/static/" + name);
    assert.equal(res.statusCode, status, name);
    assert.equal((await content(res)).length, 0);
  }
  const denied = await get(port, "/static/index.html", "POST");
  assert.equal(denied.statusCode, 405);
  assert.equal(denied.headers.allow, "GET, HEAD");
  await content(denied);
});

function trackOpens(t: TestContext, onOpen?: (fp: FileHandle) => void) {
  const open = fs.open;
  const counts = { opened: 0, closed: 0 };
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const fp = await open(...args);
    counts.opened++;
    const close = fp.close.bind(fp);
    let closed = false;
    t.mock.method(fp, "close", async () => {
      assert.equal(closed, false, "FileHandle closed more than once");
      closed = true;
      await close();
      counts.closed++;
    });
    onOpen?.(fp);
    return fp;
  });
  return counts;
}

test("shutdown waits for the active static response to release its FileHandle", { timeout: 5000 }, async t => {
  const root = await fixture(t);
  await fs.writeFile(path.join(root, "busy.bin"), Buffer.alloc(65537));
  const counts = trackOpens(t);
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const server = createHTTPServer(async (req, _body, signal) => {
    assert(signal);
    const res = await serveStatic(req, root);
    const read = res.body.read;
    res.body.read = async () => {
      const chunk = await read();
      const aborted = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      reading();
      await aborted;
      return chunk;
    };
    return res;
  }, { shutdownGraceMs: 60 });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const socket = createConnection({ port: addr.port, host: "127.0.0.1" });
  socket.on("error", () => {});
  try {
    socket.end("GET /static/busy.bin HTTP/1.1\r\nHost: local\r\n\r\n");
    socket.resume();
    await started;
    assert.deepEqual(counts, { opened: 1, closed: 0 });
    await server.shutdown();
    assert.deepEqual(counts, { opened: 1, closed: 1 });
    assert.equal(server.stats().activeRequests, 0);
  } finally {
    socket.destroy();
    await server.shutdown();
  }
});

test("HEAD closes before returning and a failing fstat releases its handle", async t => {
  const root = await fixture(t);
  await fs.writeFile(path.join(root, "x"), "hello");
  let failStat = false;
  const counts = trackOpens(t, fp => {
    if (failStat) t.mock.method(fp, "stat", async () => { throw new Error("stat failed"); });
  });
  const req = { method: "HEAD", uri: Buffer.from("/static/x"), version: "1.1", headers: [] };
  const res = await serveStatic(req, root);
  assert.equal(res.body.length, 5);
  assert.deepEqual(counts, { opened: 1, closed: 1 });
  failStat = true;
  await assert.rejects(serveStatic({ ...req, method: "GET" }, root), /stat failed/);
  assert.deepEqual(counts, { opened: 2, closed: 2 });
});

test("reader limits each read, detects truncation and closes only once", async t => {
  const root = await fixture(t);
  const fp = await fs.open(path.join(root, "x.bin"), "w+");
  const close = t.mock.method(fp, "close");
  const reader = readerFromStaticFile(fp, 65539);
  try {
    await fp.truncate(65540);
    assert.equal((await reader.read()).length, 65536);
    assert.equal((await reader.read()).length, 3);
    assert.equal((await reader.read()).length, 0);
  } finally {
    await Promise.all([reader.close!(), reader.close!()]);
  }
  assert.equal(close.mock.callCount(), 1);
  const input = await fs.open(path.join(root, "x.bin"), "r");
  const shortened = readerFromStaticFile(input, (await input.stat()).size);
  try {
    await fs.truncate(path.join(root, "x.bin"), 1);
    assert.equal((await shortened.read()).length, 1);
    await assert.rejects(shortened.read(), /end of static file/);
  } finally {
    await shortened.close!();
  }
});

async function resetAfter8KiB(res: IncomingMessage) {
  try {
    const chunk = await new Promise<Buffer>((resolve, reject) => {
      res.once("error", reject);
      res.once("end", () => reject(new Error("Response ended before reset")));
      function read() {
        const bytes = res.read(8192) as Buffer | null;
        if (!bytes) return;
        res.off("readable", read);
        resolve(bytes);
      }
      res.on("readable", read);
    });
    assert.equal(chunk.length, 8192);
    assert.equal(res.complete, false);
    res.socket!.resetAndDestroy();
  } finally { res.destroy(); }
}

test("200 resets after 8 KiB leave zero live file handles", { timeout: 30_000 }, async t => {
  const root = await fixture(t);
  const file = path.join(root, "large.bin");
  await fs.writeFile(file, "");
  await fs.truncate(file, 32 * 1024 * 1024);
  const counts = trackOpens(t);
  const port = await listen(t, root);
  for (let i = 0; i < 200; i++) {
    const res = await get(port, "/static/large.bin");
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-length"], String(32 * 1024 * 1024));
    await resetAfter8KiB(res);
  }
  const deadline = Date.now() + 5000;
  while (counts.closed < counts.opened && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(counts, { opened: 200, closed: 200 });
  t.diagnostic("FileHandles opened=200 closed=200 live=0");
});

test("gzip over HTTP preserves SHA-256 and negotiates identity and binary files", async t => {
  const root = await fixture(t);
  const port = await listen(t, root);
  const file = Buffer.alloc(4 * 1024 * 1024, "Sodaka sample text.\n");
  await fs.writeFile(path.join(root, "large.txt"), file);
  const res = await get(port, "/static/large.txt", "GET", "gzip");
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-encoding"], "gzip");
  assert.equal(res.headers["transfer-encoding"], "chunked");
  assert.equal(res.headers["content-length"], undefined);
  assert.equal(res.headers.vary, "Accept-Encoding");
  const compressed = await content(res);
  const decoded = await content(Readable.from([compressed]).pipe(createGunzip()));
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", decoded));
  assert.equal(decoded.length, file.length);
  assert.deepEqual(hash, Buffer.from(await crypto.subtle.digest("SHA-256", file)));
  assert(compressed.length < file.length / 2);
  t.diagnostic("gzip bytes=" + compressed.length + "/" + file.length + " sha256=" + hash.toString("hex"));

  for (const encoding of [undefined, "br", "gzip;q=0"]) {
    const raw = await get(port, "/static/large.txt", "GET", encoding);
    assert.equal(raw.headers["content-encoding"], undefined);
    assert.equal(raw.headers["transfer-encoding"], undefined);
    assert.equal(raw.headers["content-length"], String(file.length));
    assert.deepEqual(await content(raw), file);
  }
  for (const ext of ["png", "jpg", "zip", "gz"]) {
    const bytes = Buffer.from([0, 255, 128, 33]);
    await fs.writeFile(path.join(root, "sample." + ext), bytes);
    const raw = await get(port, "/static/sample." + ext, "GET", "gzip");
    assert.equal(raw.headers["content-encoding"], undefined);
    assert.equal(raw.headers["content-length"], String(bytes.length));
    assert.deepEqual(await content(raw), bytes);
  }
  const index = await get(await listen(t), "/static/index.html", "GET", "gzip");
  assert.equal(index.headers["content-encoding"], "gzip");
  assert.deepEqual(await content(index.pipe(createGunzip())), await fs.readFile("public/index.html"));
});

test("gzip source errors before and after committing response headers", { timeout: 5000 }, async t => {
  let release!: () => void;
  const afterHeaders = new Promise<void>(resolve => { release = resolve; });
  let closed = 0;
  const port = await listen(t, req => {
    let first = true;
    return { code: 200, headers: [Buffer.from("Content-Type: text/plain")], body: {
      length: -1,
      async read() {
        if (req.uri.toString() === "/late") {
          if (first) {
            first = false;
            return Buffer.alloc(65536, 1);
          }
          await afterHeaders;
        }
        throw new Error("source failure");
      },
      async close() { closed++; },
    } };
  });
  const early = await get(port, "/early", "GET", "gzip");
  assert.equal(early.statusCode, 500);
  assert.equal((await content(early)).length, 0);
  const late = await get(port, "/late", "GET", "gzip");
  assert.equal(late.statusCode, 200);
  assert.equal(late.headers["content-encoding"], "gzip");
  release();
  await assert.rejects(content(late), { code: "ECONNRESET" });
  assert.equal(late.complete, false);
  assert.equal(closed, 2);
});

test("reset during gzip bounds RSS and closes every source file", { timeout: 30_000 }, async t => {
  const root = await fixture(t);
  const file = path.join(root, "large.txt");
  const size = 128 * 1024 * 1024;
  const block = Buffer.from(crypto.getRandomValues(new Uint8Array(64 * 1024)));
  const fp = await fs.open(file, "w");
  try {
    for (let n = 0; n < size; n += block.length) await fp.writeFile(block);
  } finally { await fp.close(); }

  const bytes: number[] = [];
  const port = await listen(t, async req => {
    const res = await serveStatic(req, root);
    const i = bytes.push(0) - 1;
    const read = res.body.read;
    res.body.read = async () => {
      const chunk = await read();
      bytes[i] = bytes[i]! + chunk.length;
      return chunk;
    };
    return res;
  });

  async function reset() {
    const res = await get(port, "/static/large.txt", "GET", "gzip");
    assert.equal(res.headers["content-encoding"], "gzip");
    await new Promise(resolve => setTimeout(resolve, 5));
    await resetAfter8KiB(res);
  }

  await reset();
  const counts = trackOpens(t);
  const baseline = process.memoryUsage.rss();
  let peak = baseline;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 2);
  try {
    for (let i = 0; i < 20; i++) await reset();
    const deadline = Date.now() + 5000;
    while (counts.closed < counts.opened && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally { clearInterval(timer); }
  assert.deepEqual(counts, { opened: 20, closed: 20 });
  assert.equal(bytes.length, 21);
  assert(bytes.every(n => n > 0 && n < size));
  assert(peak - baseline < 64 * 1024 * 1024, "RSS delta " + (peak - baseline));
  t.diagnostic("gzip resets=20 liveFD=0 peakRSS=" + peak + " deltaRSS=" + (peak - baseline) +
    " maxSourceBytes=" + Math.max(...bytes));
});
