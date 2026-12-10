import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { test, type TestContext } from "node:test";
import { soInit, soRead } from "../src/core/tcp.ts";

function startChild(t: TestContext, args: string[]) {
  const child = spawn(process.execPath, ["--unhandled-rejections=strict", "--import", "tsx", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  return { child, closed, stderr: () => stderr };
}

test("SIGTERM finishes an active echo after the idle peer closes, then exits cleanly", {
  skip: process.platform === "win32" && "Windows does not deliver POSIX SIGTERM",
}, async t => {
  const { child, closed, stderr } = startChild(t, ["src/main.ts", "0"]);
  let ready = "";
  for await (const chunk of child.stdout) {
    ready += chunk.toString();
    if (ready.includes("\n")) break;
  }
  const bound = /^Listening on 127\.0\.0\.1:(\d+)\r?\n$/.exec(ready);
  assert(bound?.[1], stderr());
  const port = Number(bound[1]);
  const connect = () => {
    const socket = createConnection({ host: "127.0.0.1", port, noDelay: true });
    t.after(() => { socket.destroy(); });
    return soInit(socket);
  };
  const idle = connect();
  const active = connect();
  active.socket.write("POST /echo HTTP/1.1\r\nHost: local\r\nContent-Length: 2\r\n\r\na");
  let wire = "";
  while (!wire.endsWith("\r\n\r\na")) {
    const part = await soRead(active);
    assert(part.length, wire);
    wire += part.toString();
  }
  assert(child.kill("SIGTERM"));
  assert.equal((await soRead(idle)).length, 0);
  active.socket.write("bGET / HTTP/1.1\r\nHost: local\r\n\r\n");
  for (;;) {
    const part = await soRead(active);
    if (!part.length) break;
    wire += part.toString();
  }
  assert.equal(wire, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nab");
  assert.deepEqual(await closed, { code: 0, signal: null }, stderr());
});

for (const [event, trigger] of [
  ["uncaught exception", "setImmediate(() => { throw new Error('fatal fixture'); })"],
  ["unhandled rejection", "Promise.reject(new Error('fatal fixture'))"],
]) {
  test(`entry point reports ${event} on stderr and exits nonzero`, async t => {
    const { closed, stderr } = startChild(t, ["--input-type=module", "--eval",
      `await import('./src/main.ts'); ${trigger}`, "main", "0"]);
    const { code, signal } = await closed;
    assert.equal(signal, null);
    assert(code !== null && code !== 0);
    assert.match(stderr(), /Error: fatal fixture/);
  });
}
