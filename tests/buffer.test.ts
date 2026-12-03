import assert from "node:assert/strict";
import { test } from "node:test";
import { bufPop, bufPush, bufView, cutMessage, type DynBuf } from "../src/core/buffer.ts";

function emptyBuffer(): DynBuf {
  return { data: Buffer.alloc(0), offset: 0, length: 0 };
}

test("push copies input and grows by powers of two while preserving unread bytes", () => {
  const buf = emptyBuffer();
  const input = Buffer.from("abcdef");
  bufPush(buf, Buffer.alloc(0));
  assert.equal(buf.data.length, 0);
  bufPush(buf, input);
  assert.equal(buf.data.length, 32);
  input.fill(0);
  bufPop(buf, 2);

  const tail = Buffer.alloc(61, 0x7a);
  bufPush(buf, tail);
  assert.equal(buf.data.length, 128);
  assert.equal(buf.offset, 0);
  assert.deepEqual(bufView(buf), Buffer.concat([Buffer.from("cdef"), tail]));
});

test("pop compacts at half capacity and resets the offset when empty", () => {
  const buf = emptyBuffer();
  const input = Buffer.from("abcdefghijklmnopqrst");
  bufPush(buf, input);
  const storage = buf.data;
  bufPop(buf, 15);
  assert.equal(buf.offset, 15);
  assert.equal(buf.data, storage);
  assert.equal(bufView(buf).byteOffset, storage.byteOffset + 15);
  assert.deepEqual(bufView(buf), input.subarray(15));

  bufPop(buf, 1);
  assert.equal(buf.offset, 0);
  assert.equal(buf.data, storage);
  assert.deepEqual(bufView(buf), input.subarray(16));
  bufPop(buf, 2);
  bufPop(buf, 2);
  assert.equal(buf.offset, 0);
  assert.equal(bufView(buf).length, 0);
  assert.equal(buf.data, storage);
});

test("rejects out-of-range or non-integer pops without changing the buffer", () => {
  const buf = emptyBuffer();
  const input = Buffer.from("abc");
  bufPush(buf, input);
  for (const count of [-1, 4, 0.5, NaN, Infinity]) {
    assert.throws(() => bufPop(buf, count), RangeError);
    assert.equal(buf.offset, 0);
    assert.deepEqual(bufView(buf), input);
  }
  bufPop(buf, 0);
  assert.deepEqual(bufView(buf), input);
});

test("extracts complete lines as independent copies and leaves an incomplete suffix", () => {
  const buf = emptyBuffer();
  bufPush(buf, Buffer.from("123456789012345\n\nend"));
  const first = cutMessage(buf);
  assert.deepEqual(first, Buffer.from("123456789012345\n"));
  assert.equal(buf.offset, 0);
  assert.deepEqual(cutMessage(buf), Buffer.from("\n"));
  const scanned = buf.length;
  assert.equal(cutMessage(buf), null);
  assert.deepEqual(bufView(buf), Buffer.from("end"));
  bufPush(buf, Buffer.from("\n"));
  assert.deepEqual(cutMessage(buf, scanned), Buffer.from("end\n"));
  bufPush(buf, Buffer.alloc(32, 0xff));
  assert.deepEqual(first, Buffer.from("123456789012345\n"));
});

test("preserves every byte through 50,000 alternating pushes and pops", { timeout: 10_000 }, (t) => {
  const count = 50_000;
  const backlog = 16_384;
  const input = Buffer.alloc(backlog + count);
  for (let i = 0; i < input.length; i++) input[i] = (i ^ (i >>> 8)) & 0xff;

  const buf = emptyBuffer();
  bufPush(buf, input.subarray(0, backlog));
  let relocated = 0;
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    const storage = buf.data;
    bufPush(buf, input.subarray(backlog + i, backlog + i + 1));
    if (buf.data !== storage) relocated += backlog;
    assert.equal(bufView(buf)[0], input[i]);
    const offset = buf.offset;
    bufPop(buf, 1);
    if (buf.offset !== offset + 1) relocated += backlog;
  }
  assert.deepEqual(bufView(buf), input.subarray(count));
  assert(relocated <= 2 * (backlog + count), "buffer relocation must scale with bytes processed");
  t.diagnostic("50,000 push/pop pairs in " + (performance.now() - start).toFixed(1) + " ms, " + relocated + " bytes relocated");
});
