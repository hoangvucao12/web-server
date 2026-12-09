import { Readable, promises } from "node:stream";
import type { BodyReader } from "../http/types.ts";

const empty = Buffer.alloc(0);

export function bodyReaderToReadable(reader: BodyReader): Readable {
  return new Readable({
    async read() {
      try {
        const chunk = await reader.read();
        if (!this.destroyed) this.push(chunk.length ? chunk : null);
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    },
    async destroy(error, done) {
      try {
        await reader.close?.();
      } catch (cause) {
        error = cause instanceof Error ? cause : new Error(String(cause));
      }
      done(error);
    },
  });
}

export function readableToBodyReader(stream: Readable, length = -1): BodyReader {
  const iterator = stream[Symbol.asyncIterator]();
  // A stream can fail before the writer asks for the first byte.
  void promises.finished(stream, { writable: false, cleanup: true }).catch(() => {});
  const pending = new Set<(chunk: Buffer) => void>();
  let closing: Promise<void> | undefined;
  async function pull(): Promise<Buffer> {
    for (;;) {
      const { done, value } = await iterator.next();
      if (done) return empty;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (chunk.length) return chunk;
    }
  }

  async function destroy() {
    stream.destroy();
    if (!stream.closed) {
      await new Promise<void>(resolve => {
        // emitClose:false suppresses the event even when async destruction completes.
        const timer = setInterval(() => { if (stream.closed) done(); }, 10);
        function done() {
          clearInterval(timer);
          stream.off("close", done);
          resolve();
        }
        stream.once("close", done);
      });
    }
    if (stream.errored) throw stream.errored;
  }
  return {
    length,
    read() {
      if (closing) return Promise.resolve(empty);
      return new Promise<Buffer>((resolve, reject) => {
        pending.add(resolve);
        void pull().then(resolve, reject).finally(() => pending.delete(resolve));
      });
    },
    close() {
      for (const resolve of pending) resolve(empty);
      pending.clear();
      return closing ??= destroy();
    },
  };
}
