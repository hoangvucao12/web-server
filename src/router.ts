import { readerFromMemory } from "./http/body.ts";
import type { BodyReader, HTTPReq, HTTPRes } from "./http/types.ts";

const hello = Buffer.from("hello world.\n");

export function route(req: HTTPReq, body: BodyReader): HTTPRes {
  const path = req.uri.toString("latin1").split("?", 1)[0];
  return { code: 200, headers: [], body: path === "/echo" ? body : readerFromMemory(hello) };
}
