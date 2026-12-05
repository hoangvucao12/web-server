export type BodyReader = {
  length: number;
  read: () => Promise<Buffer>;
  close?: () => Promise<void>;
};

export type HTTPReq = {
  method: string;
  uri: Buffer;
  version: string;
  headers: Buffer[];
};

export type HTTPRes = {
  version?: string;
  code: number;
  reason?: string;
  headers: Buffer[];
  body: BodyReader;
};
