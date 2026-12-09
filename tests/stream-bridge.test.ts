import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { bodyReaderToReadable, readableToBodyReader } from "../src/features/stream-bridge.ts";
import { readerFromMemory } from "../src/http/body.ts";

test("binary round trip preserves length and repeatable EOF", async () => {
  const bytes = Buffer.from([0, 255, 10]);
  const body = readableToBodyReader(bodyReaderToReadable(readerFromMemory(bytes)), bytes.length);
  assert.equal(body.length, bytes.length);
  assert.deepEqual(await body.read(), bytes);
  assert.equal((await body.read()).length, 0);
  assert.equal((await body.read()).length, 0);
  await body.close!();
});

test("paused consumer bounds read-ahead and serializes source reads", async () => {
  const block = Buffer.alloc(128 * 1024);
  let reads = 0;
  let active = 0;
  let closed = 0;
  const stream = bodyReaderToReadable({
    length: -1,
    async read() {
      assert.equal(++active, 1);
      reads++;
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return block;
    },
    async close() { closed++; },
  });
  const body = readableToBodyReader(stream);
  assert.equal(body.length, -1);
  assert.equal(reads, 0);
  assert.deepEqual(await body.read(), block);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert(reads <= 2);
  await Promise.all([body.close!(), body.close!()]);
  assert.equal(closed, 1);
});

test("close waits for source cleanup before first read and during a pending read", async () => {
  for (const start of [false, true]) {
    let wake: (() => void) | undefined;
    let closed = 0;
    const stream = bodyReaderToReadable({
      length: -1,
      read: () => new Promise(resolve => { wake = () => resolve(Buffer.alloc(0)); }),
      async close() {
        await new Promise(resolve => setImmediate(resolve));
        closed++;
        wake?.();
      },
    });
    const body = readableToBodyReader(stream);
    const pending = start ? body.read().catch(() => {}) : undefined;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(Boolean(wake), start);
    await Promise.all([body.close!(), body.close!()]);
    assert.equal(closed, 1);
    await pending;
  }
});

test("source errors reach the consumer and release the reader", async () => {
  let closed = 0;
  const stream = bodyReaderToReadable({
    length: -1, async read() { throw new Error("source failed"); }, async close() { closed++; },
  });
  const body = readableToBodyReader(stream);
  await assert.rejects(body.read(), /source failed/);
  assert.equal(closed, 1);
  assert.equal(stream.destroyed, true);
});

test("a Node stream error before first read is observed", async () => {
  const stream = new Readable({ read() {} });
  const body = readableToBodyReader(stream);
  stream.destroy(new Error("early failure"));
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(body.read(), /early failure/);
});

test("close awaits asynchronous destroy after EOF or with close events disabled", { timeout: 2000 }, async () => {
  for (const consume of [false, true]) {
    let released = false;
    const stream = new Readable({
      emitClose: false, autoDestroy: false,
      read() { this.push(null); },
      destroy(error, done) {
        setImmediate(() => { released = true; done(error); });
      },
    });
    const body = readableToBodyReader(stream);
    if (consume) assert.equal((await body.read()).length, 0);
    await body.close!();
    assert.equal(released, true);
    assert.equal(stream.closed, true);
  }
});

test("a pending pull settles even when destruction emits no close event", { timeout: 1000 }, async () => {
  const stream = new Readable({ emitClose: false, read() {} });
  const body = readableToBodyReader(stream);
  const pending = body.read();
  await new Promise(resolve => setImmediate(resolve));
  await body.close!();
  assert.equal((await pending).length, 0);
});
