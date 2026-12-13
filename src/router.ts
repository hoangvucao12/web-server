import { serveStatic } from "./features/static.ts";
import { readerFromGenerator, readerFromMemory } from "./http/body.ts";
import type { BodyReader, HTTPReq, HTTPRes, RequestContext } from "./http/types.ts";
import { reverseProxy, type ProxyOptions } from "./proxy/reverse-proxy.ts";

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

export function createRouter(options: ProxyOptions): typeof route {
  const { host, port } = options.upstream;
  const prefix = options.pathPrefix;
  if (!host || /[^\x21-\x7e]|[\/\\?#@\[\]]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError("Invalid upstream address");
  }
  if (!/^\/[^\x00-\x20\x7f-\xff?#]+$/.test(prefix) || prefix.endsWith("/")) throw new RangeError("Invalid prefix");
  for (const ms of [options.connectTimeoutMs, options.responseHeaderTimeoutMs]) {
    if (ms !== undefined && (!Number.isInteger(ms) || ms < 1 || ms > 0x7fffffff)) throw new RangeError("Invalid proxy timeout");
  }
  const config = { ...options, upstream: { ...options.upstream } };
  return (req, body, signal, context) => {
    const target = req.uri.toString("latin1");
    if (target !== prefix && !target.startsWith(prefix + "/") && !target.startsWith(prefix + "?")) {
      return route(req, body, signal, context);
    }
    if (!context?.remoteAddress) throw new Error("Missing client address");
    return reverseProxy(req, body, config, context, signal);
  };
}

export function route(req: HTTPReq, body: BodyReader, signal?: AbortSignal, _context?: RequestContext): HTTPRes | Promise<HTTPRes> {
  const path = req.uri.toString("latin1").split("?", 1)[0];
  if (path?.startsWith("/static/")) return serveStatic(req, "public");
  if (path === "/stream") return { code: 200, headers: [], body: readerFromGenerator(stream(signal)) };
  return { code: 200, headers: [], body: path === "/echo" ? body : readerFromMemory(hello) };
}
