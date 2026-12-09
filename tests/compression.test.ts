import assert from "node:assert/strict";
import { test } from "node:test";
import { httpRespCompress } from "../src/features/compression.ts";
import { readerFromMemory } from "../src/http/body.ts";
import { fieldGet, fieldGetAll } from "../src/http/headers.ts";
import type { HTTPRes } from "../src/http/types.ts";

function req(values: string[], method = "GET") {
  return { method, uri: Buffer.from("/"), version: "1.1",
    headers: values.map(value => Buffer.from("Accept-Encoding: " + value, "latin1")) };
}

function response(...headers: string[]): HTTPRes {
  return { code: 200, headers: headers.map(line => Buffer.from(line)), body: readerFromMemory(Buffer.alloc(0)) };
}

test("negotiates exact gzip tokens, qvalues, wildcard and explicit exclusions", async () => {
  for (const [values, compress] of [
    [[], false], [[""], false], [["br, xgzip"], false], [["gzip"], true],
    [["br", " GZiP ; Q=0.001 "], true], [["gzip;q=1.000"], true],
    [["*;q=0.8"], true], [["*;q=0, gzip"], true], [["gzip;q=0", "*"], false],
    [["gzip, gzip;q=0.000"], false], [["gzip;q=1.001"], false], [["gzip;q=.5"], false],
    [["* , gzip;q=bad"], false], [["gzip;q=0.5, identity;q=1"], false],
    [["\u00a0gzip"], false], [["gzip;q=1\u00a0"], false],
  ] as [string[], boolean][]) {
    const res = httpRespCompress(req(values), response("Content-Type: text/plain"));
    try {
      assert.equal(fieldGet(res.headers, "content-encoding")?.toString(), compress ? "gzip" : undefined, String(values));
      assert.equal(fieldGet(res.headers, "vary")?.toString(), "Accept-Encoding");
    } finally { await res.body.close?.(); }
  }
});

test("compressible MIME, framing, Vary, and filters which preserve the original body", async () => {
  for (const mime of ["Text/Plain; charset=utf-8", "application/json", "application/javascript", "image/svg+xml"]) {
    const original = response("Content-Type: " + mime, "Content-Length: 0", "Vary: Origin", "Vary: aCcEpT-EnCoDiNg");
    const res = httpRespCompress(req(["gzip"]), original);
    try {
      assert.equal(res.body.length, -1);
      assert.equal(fieldGet(res.headers, "content-length"), undefined);
      assert.deepEqual(fieldGetAll(res.headers, "vary").map(v => v.toString()), ["Origin", "aCcEpT-EnCoDiNg"]);
      assert((await res.body.read()).length > 0);
      while ((await res.body.read()).length) {}
    } finally { await res.body.close?.(); }
  }
  for (const [method, code, headers] of [
    ["HEAD", 200, ["Content-Type: text/plain"]], ["GET", 204, ["Content-Type: text/plain"]],
    ["GET", 200, ["Content-Type: text/plain", "Content-Encoding: br"]],
    ["GET", 200, ["Content-Type: image/png"]], ["GET", 200, []],
  ] as [string, number, string[]][]) {
    const original = { ...response(...headers, "Vary: *"), code };
    const res = httpRespCompress(req(["gzip"], method), original);
    assert.equal(res.body, original.body);
    assert.deepEqual(fieldGetAll(res.headers, "vary").map(v => v.toString()), ["*"]);
  }
});

test("abort or close before source produces bytes waits for teardown", { timeout: 3000 }, async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    let wake!: (bytes: Buffer) => void;
    let closed = 0;
    const res = response("Content-Type: text/plain");
    res.body = {
      length: -1,
      read: () => new Promise(resolve => { wake = resolve; started(); }),
      async close() {
        await new Promise(resolve => setImmediate(resolve));
        wake(Buffer.alloc(0));
        closed++;
      },
    };
    const body = httpRespCompress(req(["gzip"]), res, controller.signal).body;
    const pending = body.read();
    await reading;
    if (abort) {
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await Promise.allSettled([body.close!(), body.close!()]);
    } else {
      const settled = pending.catch(() => {});
      await Promise.all([body.close!(), body.close!()]);
      await settled;
    }
    assert.equal(closed, 1);
  }
});

test("closing gzip reports a source cleanup failure", async () => {
  const res = response("Content-Type: text/plain");
  res.body = {
    length: -1,
    read: () => new Promise(() => {}),
    async close() { throw new Error("file cleanup failed"); },
  };
  const body = httpRespCompress(req(["gzip"]), res).body;
  await assert.rejects(body.close!(), /file cleanup failed/);
});
