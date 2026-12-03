export type DynBuf = {
  data: Buffer;
  offset: number;
  length: number;
};

const minCapacity = 32;
const newline = 0x0a;

export function bufView(buf: DynBuf): Buffer {
  return buf.data.subarray(buf.offset, buf.offset + buf.length);
}

export function bufPush(buf: DynBuf, data: Buffer): void {
  if (data.length === 0) return;
  let end = buf.offset + buf.length;
  if (end + data.length > buf.data.length) {
    let capacity = Math.max(minCapacity, buf.data.length * 2);
    while (capacity < buf.length + data.length) capacity *= 2;
    const next = Buffer.alloc(capacity);
    buf.data.copy(next, 0, buf.offset, end);
    buf.data = next;
    buf.offset = 0;
    end = buf.length;
  }
  data.copy(buf.data, end);
  buf.length += data.length;
}

export function bufPop(buf: DynBuf, len: number): void {
  if (!Number.isInteger(len) || len < 0 || len > buf.length) {
    throw new RangeError("Invalid buffer pop length");
  }
  buf.offset += len;
  buf.length -= len;
  if (buf.length === 0) {
    buf.offset = 0;
  } else if (buf.offset >= buf.data.length / 2) {
    buf.data.copyWithin(0, buf.offset, buf.offset + buf.length);
    buf.offset = 0;
  }
}

export function cutMessage(buf: DynBuf, scanFrom = 0): Buffer | null {
  const view = bufView(buf);
  const end = view.indexOf(newline, scanFrom);
  if (end === -1) return null;

  const message = Buffer.from(view.subarray(0, end + 1));
  bufPop(buf, message.length);
  return message;
}
