import assert from "node:assert/strict";
import fs, { type FileHandle } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readerFromStaticFile, serveStatic } from "../src/features/static.ts";
import { createHTTPServer } from "../src/http/server.ts";

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.resolve(".static-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "public");
  await fs.mkdir(root);
  return root;
}

async function listen(t: TestContext, root?: string) {
  const server = createHTTPServer(root ? req => serveStatic(req, root) : undefined);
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

function get(port: number, uri: string, method = "GET") {
  return new Promise<IncomingMessage>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: uri, method, agent: false }, resolve)
      .on("error", reject).end();
  });
}

async function content(res: IncomingMessage): Promise<Buffer<ArrayBuffer>> {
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
    socket.write("HEAD /static/index.html HTTP/1.1\r\nHost: local\r\n\r\n" +
      "GET /static/ HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n");
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    const header = "HTTP/1.1 200 OK\r\nContent-Length: " + file.length + "\r\nContent-Type: text/html\r\n";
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
    await new Promise<void>((resolve, reject) => {
      res.once("error", reject);
      function reset() {
        const first = res.read(8192) as Buffer | null;
        if (!first) return;
        res.off("readable", reset);
        assert.equal(first.length, 8192);
        assert.equal(res.complete, false);
        res.socket!.resetAndDestroy();
        resolve();
      }
      res.on("readable", reset);
    });
  }
  const deadline = Date.now() + 5000;
  while (counts.closed < counts.opened && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(counts, { opened: 200, closed: 200 });
  t.diagnostic("FileHandles opened=200 closed=200 live=0");
});
