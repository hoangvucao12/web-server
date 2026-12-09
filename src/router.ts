import { serveStatic } from "./features/static.ts";
import { readerFromGenerator, readerFromMemory } from "./http/body.ts";
import type { BodyReader, HTTPReq, HTTPRes } from "./http/types.ts";

const hello = Buffer.from("hello world.\n");

async function* stream(signal?: AbortSignal) {
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  const cancel = () => wake?.();
  signal?.addEventListener("abort", cancel);
  try {
    for (let i = 1; i <= 5; i++) {
      if (i > 1 && !signal?.aborted) {
        await new Promise<void>(resolve => {
          wake = resolve;
          timer = setTimeout(resolve, 1000);
        });
      }
      if (signal?.aborted) return;
      yield Buffer.from("line " + i + "\n");
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function route(req: HTTPReq, body: BodyReader, signal?: AbortSignal): HTTPRes | Promise<HTTPRes> {
  const path = req.uri.toString("latin1").split("?", 1)[0];
  if (path?.startsWith("/static/")) return serveStatic(req, "public");
  if (path === "/stream") return { code: 200, headers: [], body: readerFromGenerator(stream(signal)) };
  return { code: 200, headers: [], body: path === "/echo" ? body : readerFromMemory(hello) };
}
