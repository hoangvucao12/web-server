import { addAbortSignal, pipeline, promises } from "node:stream";
import { createGzip } from "node:zlib";
import { fieldDelete, fieldGet, fieldGetAll, token, validateHeader } from "../http/headers.ts";
import type { BodyReader, HTTPReq, HTTPRes } from "../http/types.ts";
import { bodyReaderToReadable, readableToBodyReader } from "./stream-bridge.ts";

function trimOWS(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

function acceptsGzip(headers: Buffer[]): boolean {
  let gzip: number | undefined;
  let wildcard = 0;
  let identity = 0;
  for (const value of fieldGetAll(headers, "accept-encoding")) {
    for (const item of value.toString("latin1").split(",")) {
      const [coding, ...params] = item.toLowerCase().split(";").map(trimOWS);
      const weight = params.length === 1 && /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params[0]!);
      const q = params.length === 0 ? 1 : weight ? Number(weight[1]) : 0;
      if (coding === "gzip") {
        if (!q) return false;
        gzip = Math.max(gzip ?? 0, q);
      } else if (coding === "*") wildcard = Math.max(wildcard, q);
      else if (coding === "identity") identity = Math.max(identity, q);
    }
  }
  const quality = gzip ?? wildcard;
  return quality > 0 && quality >= identity;
}

function gzipBody(reader: BodyReader, signal?: AbortSignal): BodyReader {
  const gzip = createGzip();
  const source = bodyReaderToReadable(reader);
  const sourceClosed = promises.finished(source, { cleanup: true }).catch((error: NodeJS.ErrnoException) => error);
  const done = new Promise<NodeJS.ErrnoException | null>(resolve => pipeline(source, gzip, resolve));
  if (signal) addAbortSignal(signal, gzip);
  const output = readableToBodyReader(gzip);
  return {
    length: -1,
    read: output.read,
    async close() {
      try {
        await output.close!();
      } finally {
        const sourceError = await sourceClosed;
        const error = await done;
        if (sourceError && sourceError.code !== "ERR_STREAM_PREMATURE_CLOSE") throw sourceError;
        if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
      }
    },
  };
}

export function httpRespCompress(req: HTTPReq, res: HTTPRes, signal?: AbortSignal): HTTPRes {
  if (res.code !== 200 || fieldGet(res.headers, "content-encoding")) return res;
  const mime = trimOWS(fieldGet(res.headers, "content-type")?.toString("latin1").split(";", 1)[0] ?? "").toLowerCase();
  const compressible = mime.startsWith("text/") ? token.test(mime.slice(5)) :
    ["application/json", "application/javascript", "image/svg+xml"].includes(mime);
  if (!compressible) return res;

  const headers = res.headers.slice();
  const varies = fieldGetAll(headers, "vary").some(value =>
    value.toString("latin1").split(",").some(name => /^(?:\*|accept-encoding)$/i.test(trimOWS(name))));
  if (!varies) headers.push(Buffer.from("Vary: Accept-Encoding"));
  if (req.method === "HEAD" || !acceptsGzip(req.headers)) return { ...res, headers };

  // The writer will only see the new headers; validate the original framing first.
  for (const header of headers) validateHeader(header, 500);
  fieldDelete(headers, "content-length");
  headers.push(Buffer.from("Content-Encoding: gzip"));
  return { ...res, headers, body: gzipBody(res.body, signal) };
}
