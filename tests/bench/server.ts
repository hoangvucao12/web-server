import { createHTTPServer } from "../../src/http/server.ts";
import { sampler } from "./metrics.ts";

if (!process.send || process.argv.slice(2).join(" ") !== "--profile baseline") {
  throw new Error("Start this loopback fixture through tests/bench/client.ts --mode idle|keepalive|fresh");
}
const config = {
  firstByteTimeoutMs: 5000, headerTimeoutMs: 10000, bodyIdleTimeoutMs: 30000,
  keepAliveTimeoutMs: 120000, writeStallTimeoutMs: 15000, shutdownGraceMs: 10000,
  maxConnections: 12000, maxBodyBytes: 128 * 2 ** 20, maxRequestsPerConnection: 1000000,
};
const server = createHTTPServer(undefined, config);
const meter = sampler(true);
let interval: NodeJS.Timeout | undefined;
process.on("message", async command => {
  if (command === "measure") {
    meter.sample();
    interval = setInterval(() => process.send?.({
      type: "sample", ...meter.sample(), stats: server.stats(),
    }), 1000);
  }
  if (command === "stop") {
    clearInterval(interval);
    meter.close();
    await server.shutdown();
    process.send?.({ type: "stopped", stats: server.stats() });
    process.disconnect();
  }
  if (command === "end") clearInterval(interval);
});
process.once("disconnect", () => {
  clearInterval(interval);
  meter.close();
  void server.shutdown();
});
server.listen(0, "127.0.0.1", 511, () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  process.send?.({ type: "ready", port: address.port, config, pid: process.pid });
});
