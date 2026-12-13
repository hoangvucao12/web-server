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
  source?: "origin" | "upstream";
  version?: string;
  code: number;
  reason?: string;
  headers: Buffer[];
  body: BodyReader;
};

export type HTTPResHead = Omit<HTTPRes, "body" | "source"> & { version: string };

export type RequestContext = {
  remoteAddress: string;
  bodyIdleTimeoutMs: number;
  writeStallTimeoutMs: number;
};

export type ServerConfig = {
  firstByteTimeoutMs: number;
  headerTimeoutMs: number;
  bodyIdleTimeoutMs: number;
  keepAliveTimeoutMs: number;
  writeStallTimeoutMs: number;
  shutdownGraceMs: number;
  maxConnections: number;
  maxBodyBytes: number;
  maxRequestsPerConnection: number;
};

export type ServerStats = {
  connections: number;
  activeRequests: number;
  completedRequests: number;
  errors: number;
  overloadRejected: number;
  timeouts: Record<import("../core/tcp.ts").TimeoutPhase, number>;
};
