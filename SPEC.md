# SPEC.md — Đặc tả Kiến trúc & Hợp đồng Kiểu dữ liệu

## 1. Kiến trúc Tổng thể Hệ thống

```text
                         +-------------------------------------------------------+
                         |                HTTP/1.1 Server (node:net)             |
                         |                                                       |
[Clients] --TCP Stream-->| TCPConn (Promise + pause/resume + TCP_NODELAY)        |
                         |   -> DynBuf (amortized O(1) push & deferred pop)      |
                         |   -> HTTPReq Parser (<= 8KB header, anti-smuggling)   |
                         |   -> Router                                           |
                         |        |                                              |
                         |        +--> Origin Handlers:                          |
                         |        |      * /echo (Zero-copy O(1) streaming)      |
                         |        |      * /stream (AsyncGenerator + chunked)    |
                         |        |      * /static/* (FileHandle + Path Guard)   |
                         |        |      * Compression Filter (gzip + Stream API)|
                         |        |                                              |
                         |        +--> L7 Reverse Proxy & Load Balancer:         |
                         |               * Load Balancer (RR / WRR / LeastConn)  |
                         |               * Active & Passive Health Checks        |
                         |               * Upstream Keep-Alive Pool              |
                         |               * HTTP/1.1 Upstream Client (node:net)   |
                         +---------------------------|---------------------------+
                                                     | TCP Stream (Backpressure)
                                                     v
                                  [Backend 1]   [Backend 2]   [Backend N]
```

---

## 2. Hợp đồng Kiểu dữ liệu Lõi (TypeScript Contracts)

Tất cả các module phải thống nhất sử dụng những kiểu dữ liệu dưới đây để đảm bảo các mốc sau ghép nối trực tiếp vào mốc trước mà không phải viết lại phần nền.

### 2.1. Tầng TCP & Bộ đệm Động (`src/core/`)

```ts
import * as net from "node:net";

// Bộ bọc net.Socket dạng Promise có backpressure tự nhiên
export type TCPConn = {
  socket: net.Socket;
  err: null | Error;
  ended: boolean;
  reader: null | {
    resolve: (value: Buffer) => void;
    reject: (reason: Error) => void;
  };
};

// Bộ đệm động đạt amortized O(1) cho cả bufPush và bufPop
export type DynBuf = {
  data: Buffer;
  offset: number; // Vị trí byte hợp lệ đầu tiên (dùng cho deferred compaction)
  length: number; // Số byte dữ liệu hợp lệ hiện có (tính từ offset)
};

// Ngoại lệ ở tầng giao thức HTTP (để gửi response lỗi chuẩn trước khi đóng socket)
export class HTTPError extends Error {
  constructor(
    public readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "HTTPError";
  }
}

// Ngoại lệ khi giao tiếp với máy chủ upstream ở chế độ Reverse Proxy
export class UpstreamError extends Error {
  constructor(
    public readonly kind:
      | "CONNECT_FAILED"
      | "TIMEOUT"
      | "BAD_RESPONSE"
      | "NO_HEALTHY_UPSTREAM"
      | "PREMATURE_CLOSE",
    message: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}
```

### 2.2. Tầng Giao thức HTTP/1.1 (`src/http/`)

```ts
// Hợp đồng đọc Body theo luồng — giữ mức RAM O(1) cho mọi kích thước payload
export type BodyReader = {
  // Giá trị Content-Length nếu biết trước; -1 nếu không biết (chunked / stream / gzip / EOF)
  length: number;
  // Đọc mảnh dữ liệu tiếp theo; trả về Buffer rỗng (length === 0) khi gặp EOF
  read: () => Promise<Buffer>;
  // Giải phóng tài nguyên nền (FileHandle, AsyncGenerator, zlib stream, upstream conn)
  // BẮT BUỘC có tính idempotent (gọi nhiều lần vẫn an toàn)
  close?: () => Promise<void>;
};

// Request HTTP: giữ URI & Headers ở dạng Buffer để an toàn với byte thô ngoài chuẩn UTF-8
export type HTTPReq = {
  method: string;
  uri: Buffer;
  version: string; // "1.0" | "1.1"
  headers: Buffer[];
};

// Response HTTP (dùng chung cho cả Origin Server và kết quả parse từ Upstream)
export type HTTPRes = {
  version?: string; // "1.0" | "1.1" (điền khi parse response từ upstream)
  code: number;
  reason?: string;
  headers: Buffer[];
  body: BodyReader;
};
```

### 2.3. Tầng Reverse Proxy, Load Balancer & Upstream Pool (`src/proxy/`)

```ts
export type LoadBalancerStrategy =
  | "round-robin"
  | "weighted-round-robin"
  | "least-connections";

export type UpstreamNodeConfig = {
  id: string;
  host: string;
  port: number;
  weight?: number; // Mặc định = 1 (dùng cho weighted-round-robin)
};

export type UpstreamNodeState = {
  config: UpstreamNodeConfig;
  healthy: boolean;
  activeConnections: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  unhealthyUntil: number; // Timestamp (ms) cho Passive Health Check cooldown
};

export type HealthCheckConfig = {
  enabled: boolean;
  path: string;                 // Ví dụ: "/health"
  intervalMs: number;           // Chu kỳ active check (mặc định 5000ms)
  timeoutMs: number;            // Timeout mỗi lần probe (mặc định 2000ms)
  unhealthyThreshold: number;   // Số lần lỗi liên tiếp -> đánh dấu unhealthy (mặc định 2)
  healthyThreshold: number;     // Số lần OK liên tiếp -> khôi phục healthy (mặc định 2)
  passiveCooldownMs: number;    // Thời gian tạm loại node sau lỗi thụ động (mặc định 10000ms)
};

export type UpstreamPoolConfig = {
  maxIdlePerUpstream: number;   // Số socket rảnh tối đa giữ lại cho mỗi backend (mặc định 16)
  idleTimeoutMs: number;        // Đóng socket rảnh quá hạn (mặc định 30000ms)
  connectTimeoutMs: number;     // Timeout mở kết nối TCP mới (mặc định 3000ms)
  responseHeaderTimeoutMs: number; // Timeout chờ upstream trả xong response header (mặc định 10000ms)
};

export type ProxyRouteConfig = {
  pathPrefix: string;           // Ví dụ: "/api"
  stripPrefix?: boolean;        // Có cắt pathPrefix trước khi gửi xuống upstream không
  strategy: LoadBalancerStrategy;
  upstreams: UpstreamNodeConfig[];
  healthCheck: HealthCheckConfig;
  pool: UpstreamPoolConfig;
  maxRetries: number;           // Số lần failover tối đa sang node khác (mặc định 2)
};
```

---

## 3. Quy tắc Giao thức & Hành vi Chi tiết (RFC 9110 / RFC 9112)

### 3.1. Xử lý Header & Chống Lỗ hổng Bảo mật
* **Giới hạn Header:** Hằng số `kMaxHeaderLen = 8192` bytes (8 KB) áp dụng cho cả Request Header từ client lẫn Response Header từ upstream. Vượt quá giới hạn: ném `HTTPError(413, "header is too large")` (với client) hoặc `UpstreamError("BAD_RESPONSE", ...)` (với upstream).
* **So khớp Header:** Mọi hàm tra cứu (`fieldGet`, `fieldGetAll`, `fieldDelete`) phải so khớp tên trường **không phân biệt hoa/thường** (*case-insensitive*) và loại bỏ *Optional Whitespace* (`OWS`: `0x20`, `0x09`) ở hai đầu giá trị.
* **Kiểm tra hợp lệ cú pháp:**
  * Tên trường (*field-name*) chỉ được chứa các ký tự `tchar` hợp lệ theo RFC 9110 (không chứa dấu cách trước dấu `:`).
  * Giá trị trường (*field-value*) **cấm tuyệt đối** chứa ký tự `CR` (`\r`) hoặc `LF` (`\n`) để chống *CRLF Injection*.
* **Chống HTTP Request Smuggling:**
  * Nếu một Request chứa **đồng thời** `Content-Length` và `Transfer-Encoding` → từ chối ngay bằng `400 Bad Request` và đóng kết nối.
  * Nếu Request có nhiều header `Content-Length` với các giá trị khác nhau → trả `400 Bad Request`.
  * `Content-Length` phải khớp chính xác chuỗi chữ số thập phân không âm (`/^\d+$/`) và không vượt `Number.MAX_SAFE_INTEGER`.

### 3.2. Quy tắc Xác định Độ dài Body

#### A. Phía Server đọc Request Body (`readerFromReq`)
1. Nếu `method` là `GET` hoặc `HEAD`: không được phép có body. Nếu có `Content-Length > 0` hoặc có `Transfer-Encoding` → trả `400 Bad Request`.
2. Nếu có cả `Content-Length` và `Transfer-Encoding` → trả `400 Bad Request`.
3. Nếu `Transfer-Encoding` chứa `chunked` (ở vị trí cuối) → dùng `readerFromChunked(conn, buf)`.
4. Nếu có `Content-Length` hợp lệ → dùng `readerFromConnLength(conn, buf, len)`.
5. Nếu không có cả hai → coi là không có body (`readerFromMemory(Buffer.alloc(0))`).

#### B. Phía Proxy Client đọc Response Body từ Upstream (`readerFromRes`)
*(Lưu ý: Luật xác định độ dài của HTTP Response khác với Request theo RFC 9112 mục 6.3!)*
1. Nếu request gốc là `HEAD`, hoặc `res.code` thuộc nhóm `1xx` (`100–199`), `204 No Content`, `304 Not Modified` → **Response luôn không có body** (bất kể header `Content-Length` ghi bao nhiêu!).
2. Nếu `Transfer-Encoding` có `chunked` → dùng `readerFromChunked(conn, buf)`.
3. Nếu có `Content-Length` hợp lệ → dùng `readerFromConnLength(conn, buf, len)`.
4. Nếu không có cả hai → đọc cho tới khi upstream đóng kết nối (`readerFromEOF(conn, buf)`), và đánh dấu kết nối upstream này **không được tái sử dụng** trong Keep-Alive Pool.

### 3.3. Hợp đồng Vòng đời Tài nguyên & Xả Body (Keep-Alive Invariants)
* **Drain Unread Request Body:** Trong `serveClient`, sau khi gửi xong response cho HTTP/1.1, bắt buộc chạy `while ((await reqBody.read()).length > 0) {}` (nếu kết nối không bị đánh dấu đóng) để căn lại con trỏ TCP đúng byte đầu của request tiếp theo.
* **Đóng `BodyReader` trong `finally`:** Mọi `res.body.close?.()` phải nằm trong khối `finally` của `serveClient`. Nếu có chuỗi bọc nhiều lớp (ví dụ `gzip` bọc ngoài `staticFile`), gọi `close()` ở lớp ngoài cùng phải lan truyền đóng sạch mọi lớp bên trong.
* **Hủy sớm ở Proxy:** Nếu client ngắt kết nối giữa chừng khi đang stream từ upstream, `res.body.close()` phải hủy ngay kết nối upstream (không trả socket đang đọc dở về Keep-Alive Pool!).

### 3.4. Luật Chuẩn hóa Header của Reverse Proxy (RFC 9110 mục 7.6.1)
1. **Loại bỏ toàn bộ Hop-by-Hop Headers** ở cả chiều Request gửi xuống upstream lẫn Response trả về client:
   * Danh sách cố định: `connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `te`, `trailer`, `transfer-encoding` *(do tầng writer tự sinh lại nếu cần)*, `upgrade`.
   * Danh sách động: Mọi tên header được liệt kê bên trong giá trị của chính header `Connection` (ví dụ `Connection: keep-alive, x-custom-hop` → phải xóa cả `x-custom-hop`).
2. **Bổ sung / Cập nhật Forwarding Headers** khi gửi xuống upstream:
   * `X-Forwarded-For`: Nối địa chỉ IP của client (`socket.remoteAddress`) vào cuối danh sách hiện có (nếu đã tồn tại), hoặc tạo mới.
   * `X-Forwarded-Host`: Ghi lại giá trị header `Host` gốc mà client gửi tới proxy.
   * `X-Forwarded-Proto`: Đặt giá trị `http`.
   * Cập nhật `Host` (tùy chọn giữ nguyên hoặc ghi theo `upstream.host:port` theo cấu hình).

### 3.5. Chính sách Failover & Tính Lũy đẳng (Idempotence Safety)
* Khi upstream node gặp lỗi trong quá trình proxy:
  * **Lỗi trước khi gửi byte nào của Request (ví dụ `CONNECT_FAILED` — không thể mở kết nối TCP, hoặc socket cũ trong pool vừa bị backend đóng trước lúc ghi):** Được phép tự động failover sang node khỏe mạnh tiếp theo cho **mọi HTTP method** (kể cả `POST`), vì backend chắc chắn chưa thực thi request.
  * **Lỗi sau khi đã bắt đầu gửi Request (ví dụ `TIMEOUT` hoặc `PREMATURE_CLOSE` giữa chừng):** **CHỈ** được phép retry/failover nếu request là **idempotent** (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`) và **chưa gửi một byte response header nào về cho client** (và request body rỗng hoặc có thể đọc lại). Tuyệt đối **không retry** `POST` / `PATCH` đã gửi đi để tránh tạo trùng giao dịch.
* Mã phản hồi lỗi chuẩn của Proxy:
  * Không có upstream nào khỏe mạnh hoặc lỗi kết nối sau khi hết lượt retry → trả `502 Bad Gateway` hoặc `503 Service Unavailable`.
  * Upstream phản hồi quá thời gian `responseHeaderTimeoutMs` → trả `504 Gateway Timeout`.

### 3.6. Vận hành origin HTTP/1.1 từ Mốc 6.1

**Cấu hình.** Server nhận tùy chọn tại thời điểm khởi tạo. Các giá trị sau là mặc định đề xuất để triển khai và kiểm thử. Các giới hạn là số nguyên an toàn dương, timeout nằm trong miền timer Node (1 đến 2.147.483.647 ms). Cấu hình sai phải báo lỗi trước khi listen.

| Trường | Mặc định | Ý nghĩa |
|---|---:|---|
| `firstByteTimeoutMs` | 5.000 | Từ accept tới byte đầu của request đầu tiên |
| `headerTimeoutMs` | 10.000 | Deadline tuyệt đối từ byte đầu của header đến đủ delimiter |
| `bodyIdleTimeoutMs` | 30.000 | Một lần chờ thêm byte từ mạng để đọc hoặc xả request body |
| `keepAliveTimeoutMs` | 5.000 | Sau khi hoàn tất lượt trước và không có byte request kế tiếp trong buffer |
| `writeStallTimeoutMs` | 15.000 | Chờ tiến triển khi đang thực hiện ghi socket |
| `shutdownGraceMs` | 10.000 | Một deadline chung cho các kết nối khi shutdown |
| `maxConnections` | 1.024 | Số socket origin được nhận phục vụ đồng thời |
| `maxBodyBytes` | 134.217.728 | Payload request sau khi bỏ chunk framing, giữ được hồi quy 100 MiB |
| `maxRequestsPerConnection` | 1.000 | Response cho request thứ N đóng kết nối |

**Admission và framing.** Khi đủ slot, gửi best-effort `503` với body rỗng và `Connection: close` trong tối đa 250 ms. Cho tối đa 16 socket cùng ghi từ chối, hủy ngay phần vượt dự phòng. Kiểm tra framing theo §3.1–3.2 trước giới hạn kích thước. Với Content-Length hợp lệ vượt trần, trả 413 trước khi gọi handler. Với chunked, so size của mỗi chunk với ngân sách payload còn lại trước khi phát dữ liệu chunk đó. Cùng một reader và ngân sách áp dụng cho handler, echo và drain. Request thứ N vẫn được phục vụ, mọi byte của request N+1 trong buffer được bỏ khi đóng.

**Deadline.** EOF sạch lúc chờ request kết thúc kết nối. Header/body dở gặp EOF theo đường lỗi framing. Khi hết hạn chờ byte đầu hoặc keep-alive thì đóng im lặng. Header dở hoặc lần kéo body từ mạng hết hạn có thể trả 408 rồi đóng nếu chưa bắt đầu response. Sau lần bắt đầu ghi header của response hiện tại, mọi lỗi muộn (kể cả 413 lúc drain) kết thúc kết nối, tuyệt đối tránh ghi thêm status line. Timeout ghi luôn hủy socket. Timer đọc body chỉ tồn tại trong lúc thực sự chờ mạng, kể cả khi đọc dòng size/trailer. Dữ liệu có sẵn trong DynBuf được xử lý trước khi chờ. Header pipelined đã nhận đủ đúng hạn được xử lý khi đến lượt. Với prefix còn dở, giữ thời điểm quan sát byte đầu của prefix qua lần chuyển request. Mỗi thao tác dọn timer và listener khi hoàn tất, EOF, lỗi hoặc hủy.

**Shutdown.** SIGINT/SIGTERM chuyển server sang draining một lần, chặn admission và đóng listener. Đóng ngay kết nối chờ byte đầu, chờ keep-alive hoặc header chưa hoàn tất. Request đã nhận đủ header và bắt đầu xử lý được chạy tới hết response, đóng reader trong finally. Chỉ drain body để tái sử dụng socket khi còn được phép tái sử dụng. Kiểm tra draining trước khi dispatch kể cả request đã nằm trong DynBuf, và ngay trước khi commit header để đặt Connection: close. Nếu header đã ghi thì đóng sau response. Đến deadline, abort signal của kết nối và hủy socket, đánh thức I/O đang chờ. Hoàn tất shutdown khi listener, socket, tác vụ serveClient và phần cleanup do server sở hữu đã kết thúc. Nhiều lời gọi dùng cùng một lần dừng. Lỗi request được xử lý ở biên kết nối. Ngoại lệ toàn cục chưa xử lý phải ghi nguyên nhân và kết thúc tiến trình với mã khác 0.

**Thống kê.** Snapshot chỉ đọc theo tiến trình, với gauge kết nối đã admission còn mở và request đang xử lý, cùng counter lượt hoàn tất, lỗi, timeout theo giai đoạn và từ chối quá tải. Quy ước tăng giảm và bằng chứng cho các cuộc đua giữa timeout, reset và shutdown nằm trong [kế hoạch](plans/moc-06-1-origin-lifecycle.md).
