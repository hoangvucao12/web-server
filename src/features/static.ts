import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { HTTPError } from "../core/errors.ts";
import { readerFromMemory } from "../http/body.ts";
import type { BodyReader, HTTPReq, HTTPRes } from "../http/types.ts";

const empty = Buffer.alloc(0);
const windowsDevice = /^(?:con(?:in\$|out\$)?|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const mime: Record<string, string> = {
  ".html": "text/html", ".css": "text/css", ".js": "application/javascript",
  ".json": "application/json", ".txt": "text/plain", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".wasm": "application/wasm",
};

function staticPath(uri: Buffer): string {
  const query = uri.indexOf(0x3f);
  const raw = uri.subarray("/static/".length, query < 0 ? uri.length : query);
  let name: string;
  try {
    name = decodeURIComponent(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch {
    throw new HTTPError(400, "Invalid path encoding");
  }
  if (name.includes("\0")) throw new HTTPError(400, "Invalid path");
  const parts = name.split("/");
  const invalidWindowsName = process.platform === "win32" &&
    parts.some(part => /[. ]$/.test(part) || windowsDevice.test(part));
  if (name.startsWith("/") || /[\\:]/.test(name) || parts.includes("..") || invalidWindowsName) {
    throw new HTTPError(403, "Forbidden path");
  }
  return name;
}

async function insideRoot(root: string, candidate: string): Promise<string> {
  const actual = await fs.realpath(candidate);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (actual !== root && !actual.startsWith(prefix)) {
    throw new HTTPError(403, "Forbidden path");
  }
  return actual;
}

export function readerFromStaticFile(fp: FileHandle, size: number): BodyReader {
  let remaining = size;
  let closing: Promise<void> | undefined;
  return {
    length: size,
    async read() {
      if (closing || remaining === 0) return empty;
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await fp.read(buffer);
      if (!bytesRead) throw new Error("Unexpected end of static file");
      remaining -= bytesRead;
      return buffer.subarray(0, bytesRead);
    },
    close() {
      return closing ??= fp.close();
    },
  };
}

export async function serveStatic(req: HTTPReq, root: string): Promise<HTTPRes> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return { code: 405, reason: "Method Not Allowed", headers: [Buffer.from("Allow: GET, HEAD")], body: readerFromMemory(empty) };
  }
  const name = staticPath(req.uri);
  try {
    const base = await fs.realpath(root);
    let file = await insideRoot(base, path.resolve(base, name));
    let info = await fs.stat(file, { bigint: true });
    if (info.isDirectory()) {
      file = await insideRoot(base, path.join(file, "index.html"));
      info = await fs.stat(file, { bigint: true });
    } else if (name.endsWith("/")) {
      throw new HTTPError(404, "Not found");
    }
    // Opening a FIFO for reading can block before a handle is available to close.
    if (!info.isFile()) throw new HTTPError(403, "Not a regular file");

    const fp = await fs.open(file, "r");
    let transferred = false;
    try {
      const stat = await fp.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || await insideRoot(base, file) !== file) {
        throw new HTTPError(403, "File changed before opening");
      }
      const size = Number(stat.size);
      if (!Number.isSafeInteger(size)) throw new Error("Invalid file size");
      const type = mime[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      const headers = [Buffer.from("Content-Type: " + type)];
      if (req.method === "HEAD") {
        return { code: 200, headers, body: { length: size, async read() { return empty; } } };
      }
      const body = readerFromStaticFile(fp, size);
      transferred = true;
      return { code: 200, headers, body };
    } finally {
      if (!transferred) await fp.close();
    }
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "ENOENT": case "ENOTDIR": throw new HTTPError(404, "Not found");
      case "EACCES": case "EPERM": case "ELOOP": throw new HTTPError(403, "Forbidden");
      default: throw error;
    }
  }
}
