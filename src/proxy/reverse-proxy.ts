import { HTTPError } from "../core/errors.ts";
import { fieldGet, fieldGetAll, forwardRequestHeaders, stripHopByHopHeaders } from "../http/headers.ts";
import type { BodyReader, HTTPReq, HTTPRes, RequestContext } from "../http/types.ts";
import { requestUpstream, type UpstreamNodeConfig } from "./client.ts";

export type ProxyOptions = {
  upstream: UpstreamNodeConfig;
  pathPrefix: string;
  stripPrefix?: boolean;
  connectTimeoutMs?: number;
  responseHeaderTimeoutMs?: number;
};

export async function reverseProxy(req: HTTPReq, body: BodyReader, options: ProxyOptions,
  context: RequestContext, signal?: AbortSignal): Promise<HTTPRes> {
  if (fieldGet(req.headers, "expect")) throw new HTTPError(417, "Expectation failed");
  const codings = fieldGetAll(req.headers, "transfer-encoding");
  if (codings.length && (codings.length > 1 || codings[0]!.toString("latin1").toLowerCase() !== "chunked")) {
    throw new HTTPError(501, "Unsupported transfer coding");
  }

  const { host, port } = options.upstream;
  const authority = (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
  const headers = forwardRequestHeaders(req.headers, context.remoteAddress, authority);
  let uri = req.uri;
  if (options.stripPrefix) {
    uri = uri.subarray(options.pathPrefix.length);
    if (uri[0] !== 47) uri = Buffer.from("/" + uri.toString("latin1"), "latin1");
  }
  const res = await requestUpstream({ method: req.method, uri, headers, version: "1.1" }, body, {
    upstream: options.upstream,
    connectTimeoutMs: options.connectTimeoutMs ?? 3000,
    responseHeaderTimeoutMs: options.responseHeaderTimeoutMs ?? 10_000,
    bodyIdleTimeoutMs: context.bodyIdleTimeoutMs,
    writeStallTimeoutMs: context.writeStallTimeoutMs,
  }, signal);
  try {
    res.headers = stripHopByHopHeaders(res.headers);
    return res;
  } catch (error) {
    await res.body.close?.();
    throw error;
  }
}
