export class HTTPError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "HTTPError";
    this.code = code;
  }
}

export const reasons: Readonly<Record<number, string>> = {
  200: "OK",
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  413: "Content Too Large",
  417: "Expectation Failed",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

type UpstreamErrorKind = "CONNECT_FAILED" | "TIMEOUT" | "BAD_RESPONSE" | "NO_HEALTHY_UPSTREAM" | "PREMATURE_CLOSE";

export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  readonly retryable: boolean;

  constructor(kind: UpstreamErrorKind, message: string, retryable = false) {
    super(message);
    this.name = "UpstreamError";
    this.kind = kind;
    this.retryable = retryable;
  }
}
