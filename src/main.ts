import { createHTTPServer } from "./http/server.ts";

const server = createHTTPServer();

async function stop() {
  try {
    await server.shutdown();
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.listen(Number(process.argv[2] ?? 1234), "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") console.log(`Listening on ${address.address}:${address.port}`);
});
