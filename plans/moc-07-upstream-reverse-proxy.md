# Mốc 7 — HTTP/1.1 Upstream Client & L7 Reverse Proxy · Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Chuyển tiếp request và response qua một backend HTTP/1.1, giữ đúng byte, backpressure và bộ nhớ phụ trợ O(1) theo kích thước payload.

**Architecture:** Router chọn backend từ cấu hình. Proxy chuẩn hóa header, client TCP ghi request rồi đọc response trên một kết nối mới cho mỗi lượt. Sau khi nhận header cuối, client giao quyền đóng socket cho `HTTPRes.body` để `serveClient` tiếp tục quản lý ghi, hủy và đóng trong `finally`.

**Tech Stack:** Node.js LTS v20+, TypeScript strict, `node:net`, `node:test`, `node:assert/strict`, `tsx`.

**Spec:** [SPEC §2.1–2.3 và §3.1–3.6](../SPEC.md) · [MILESTONES, Mốc 7](../MILESTONES.md) · [AGENTS §2–4](../AGENTS.md).

**Đã duyệt và kiểm chứng · 14/12/2026.** Baseline tại `D:\web-server` là `main@1cb0dafdbbe3d0942155274011ae6091c51db6de`, Node v24.15.0 trên Windows. Cây làm việc sạch trước khi lập kế hoạch. Khi triển khai chỉ có kế hoạch này chưa được Git theo dõi.

## Global Constraints

- Giữ `"strict": true`, `"noUncheckedIndexedAccess": true`, NodeNext, 0 runtime dependency. Giữ API và hành vi Mốc 1–6.1.
- Chỉ dùng module theo AGENTS §2. Cấm `node:http`, `node:https`, `node:http2` trong `src/`. Chỉ dùng `node:http` trong `tests/` cho mock hoặc client đối chiếu.
- Giữ `{ pauseOnConnect: true, noDelay: true, allowHalfOpen: true }` phía server. Upstream bật `noDelay: true`, pause trước đọc. Mỗi socket tối đa một lần đọc đang chờ.
- Không dùng API `*Sync` trên đường request/proxy, không `Buffer.concat` trong vòng đọc. Chờ `soWrite` hoàn tất callback và drain trước khi kéo mảnh kế tiếp.
- Giới hạn mỗi header block 8192 byte kể cả delimiter. Giữ 400 cho request có CL + TE, CL mâu thuẫn, CR/LF hoặc GET/HEAD có body trái phép. Giữ 413 cho header hay payload client quá giới hạn. CL là Content-Length, TE trong tài liệu là Transfer-Encoding, phân biệt với trường HTTP `TE`.
- Tất cả socket, reader, timer và listener tạm đều có chủ sở hữu và đường dọn idempotent. Không retry, pool, load balancing, health check, failover, CONNECT tunnel hay nâng cấp giao thức. Không sửa benchmark hoặc tài liệu chuẩn, không commit hay deploy.

## Review Focus

1. Body đi cùng header cuối hoặc sau nhiều phản hồi 1xx phải còn nguyên byte, không đọc thêm khi chưa cần (M7.2, M7.4).
2. `Connection` lặp, khác hoa thường, chỉ đích danh cả header forwarding hoặc framing phải được lọc trước khi sinh lại trường của hop mới (M7.3).
3. HEAD/204/304 với CL khác 0 và backend giữ socket mở phải kết thúc ngay, không làm lệch response tiếp theo (M7.2, M7.5).
4. Client hủy hoặc hết hạn shutdown giữa connect, ghi upload, đợi header hay đọc body phải giải phóng upstream, kể cả trước khi handler trả về (M7.1, M7.4, M7.6).
5. Lỗi client lúc upload và lỗi upstream sau khi bắt đầu trả response phải giữ đúng nguồn lỗi, không ghi hai status line (M7.4–M7.6).

---

## Hiện trạng trước triển khai và lựa chọn đã duyệt

| Điểm tích hợp | Hiện trạng → đề xuất Mốc 7 |
|---|---|
| [Router](../src/router.ts) và [entry point](../src/main.ts) | Hiện chỉ có origin. Bật proxy khi truyền đủ host và port, ví dụ `npm start -- 1234 127.0.0.1 9000`. Không truyền backend thì giữ nguyên origin. Khớp đúng `/api` và `/api/…`, giữ prefix mặc định, hỗ trợ `stripPrefix` qua factory. |
| [Server](../src/http/server.ts) | Handler hiện nhận 3 tham số. Thêm context tùy chọn thứ tư lấy IP từ socket và timeout I/O từ cấu hình đã kiểm tra. Giữ AbortSignal ở vị trí thứ ba. Không đưa cấu hình object vào `ServerConfig` vốn chỉ chấp nhận số. |
| [Parser](../src/http/parser.ts), [body](../src/http/body.ts) và [buffer](../src/core/buffer.ts) | Dùng lại `cutHeaderBlock`, reader CL/chunked, `bufPush` và `bufPop` với DynBuf riêng của upstream. Đọc framing trước khi lọc header. Lỗi parse từ upstream phải được đổi sang lỗi gateway. |
| [Writer](../src/http/writer.ts) và [compression](../src/features/compression.ts) | Writer đang sinh CL từ `body.length` và đọc trước mảnh đầu khi độ dài chưa biết. Giữ cách commit này. Dùng `res.source === "upstream"` để phân biệt response proxy, giữ nguyên Content-Encoding và byte từ backend, chỉ áp dụng gzip hiện có cho origin. |
| Kết nối và timeout | Ghi Host theo backend, lưu Host gốc trong X-Forwarded-Host. Dùng mặc định SPEC §2.3 là 3000 ms cho connect, 10000 ms cho toàn bộ header sau khi ghi xong request. dùng lại `bodyIdleTimeoutMs` và `writeStallTimeoutMs` cho từng lần đọc body và ghi upstream, mặc định 30000/15000 ms. |

**Giới hạn thiết kế.** Theo thứ tự Mốc 7, upload hoàn tất trước khi đọc response. Không hỗ trợ backend bắt buộc client đọc response đồng thời với upload. từ chối `Expect` bằng 417 trước connect để tránh hai phía chờ nhau. Không nhận đích kết nối từ Host, URI hay X-Forwarded-*.

## Các bước sau khi duyệt

Làm tuần tự M7.1 → M7.6. Mỗi bước ghi lệnh, exit code và bằng chứng tại gốc repo. Các lệnh test tập trung dưới đây chạy lần đầu để xác nhận đúng hành vi còn thiếu, chạy lại sau thay đổi để yêu cầu toàn bộ ca liên quan pass. Chỉ đánh dấu khi đã kiểm chứng.

### M7.1 — Kết nối TCP và hủy theo deadline

**Sửa** [errors.ts](../src/core/errors.ts), [tcp.ts](../src/core/tcp.ts), [tcp.test.ts](../tests/tcp.test.ts). Dùng `soInit(socket: Socket): TCPConn` hiện có.

- [x] Thêm ca `connect paused`, `refused`, `abort before/during connect`, `timeout races completion`. Backend gửi byte ngay khi accept. Kiểm tra `socket.isPaused() === true`, lần đọc đầu đủ byte, lỗi chỉ settle một lần, không còn timer/listener tạm. Dùng tác vụ chờ chủ động cho timeout, không dựa vào IP ngoài mạng.
- [x] Chạy `node --import tsx --test tests/tcp.test.ts`, xác nhận thiếu API mới.
- [x] Thêm `UpstreamError(kind: UpstreamErrorKind, message: string, retryable = false)`. Kiểu `UpstreamErrorKind` là union của CONNECT_FAILED, TIMEOUT, BAD_RESPONSE, NO_HEALTHY_UPSTREAM và PREMATURE_CLOSE theo SPEC §2.1. Gán thuộc tính tường minh như HTTPError để Node chạy TS trực tiếp. Chỉ đặt retryable cho lỗi kết nối chắc chắn chưa gửi byte nào, không thực hiện retry.
- [x] Thêm `withTimeout<T>(run: () => Promise<T>, timeoutMs: number, cancel: () => void, signal?: AbortSignal): Promise<T>`. Dùng deadline đơn điệu, kiểm tra cả khi hoàn tất sát hạn. Hết hạn hoặc abort phải hủy I/O thật, quan sát kết quả muộn, dọn timer và listener trong finally. Không để promise thua cuộc tiếp tục đọc.
- [x] Thêm `soConnect(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<TCPConn>`. Khởi tạo socket và `soInit` trước connect, bật noDelay, xử lý connect/error/close đồng thời. Từ chối kết nối → CONNECT_FAILED, quá hạn → TIMEOUT, giữ nguyên abort. Hủy socket nếu chưa bàn giao thành công.
- [x] Chạy lại test TCP, kiểm tra cả EOF, reset, drain và write timeout cũ.

### M7.2 — Parse response và xác định body

**Sửa** [types.ts](../src/http/types.ts), [parser.ts](../src/http/parser.ts), [body.ts](../src/http/body.ts). **Tạo** `tests/upstream.test.ts`. **Sửa** [package.json](../package.json) để thêm file này vào danh sách test hiện có.

- [x] Viết ca status HTTP/1.0 và 1.1, reason rỗng hoặc nhiều từ, byte latin1, status sai, field sai, header chia từng byte, 8192/8193 byte. Kiểm tra header và body chung một lần đọc vẫn trả đúng prefix sau compaction.
- [x] Kiểm tra HEAD, 100, 103, 204, 304 với CL 99 đều trả `(await reader.read()).length === 0`, không gọi mạng. Kiểm tra CL 0, CL trùng bằng nhau, xung đột, số âm/tràn, chunk chia đôi có extension/trailer, EOF sạch lặp lại và EOF trước đủ dữ liệu.
- [x] Chạy `node --import tsx --test tests/upstream.test.ts tests/http.test.ts`, xác nhận thiếu parser/reader.
- [x] Khai báo `HTTPResHead = Omit<HTTPRes, "body" | "source"> & { version: string }`. Thêm `parseHTTPRes(data: Buffer): HTTPResHead`. Chỉ nhận status 3 chữ số 100–599, kiểm tra reason bằng `fieldValue`, mọi field bằng `validateHeader`. Chuẩn hóa lỗi response thành BAD_RESPONSE. Giữ lỗi request hiện có của `cutHeaderBlock`.
- [x] Thêm `readerFromEOF(conn: TCPConn, buf: DynBuf): BodyReader` có length −1, trả byte đệm trước khi kéo socket, phân biệt FIN sạch với reset. Kết nối này luôn đóng sau lượt.
- [x] Thêm `readerFromRes(conn: TCPConn, buf: DynBuf, reqMethod: string, res: HTTPResHead): BodyReader`. Thứ tự SPEC §3.2B là không body → chunked → CL hợp lệ → EOF. Tái dùng kiểm tra CL thập phân an toàn của request, giữ nguyên ngân sách body chỉ cho request. Khi response có chunked và CL, bỏ CL theo thứ tự ưu tiên. báo BAD_RESPONSE nếu transfer coding không giải được, tránh mất thông tin sau lọc.
- [x] Chạy lại hai file test. Xác minh byte sau CL hoặc trailer còn nguyên và các lỗi framing request vẫn trả đúng mã.

### M7.3 — Lọc header và ghi request theo luồng

**Sửa** [headers.ts](../src/http/headers.ts), [writer.ts](../src/http/writer.ts), `tests/upstream.test.ts`. Dùng `fieldGetAll`, `fieldDelete`, `validateHeader` và `soWrite(conn: TCPConn, data: Buffer): Promise<void>`.

- [x] Kiểm thử nhiều dòng `Connection: keep-alive, x-secret-hop` kèm token lặp, tab, tên khác hoa thường, XFF nhiều dòng, Host gốc có port, header đích danh bị xóa, hai Set-Cookie và input không đổi. Kiểm tra raw request có đúng một framing, chunk kết thúc đúng một lần, không kéo thêm khi ghi bị chặn.
- [x] Chạy `node --import tsx --test tests/upstream.test.ts tests/http.test.ts`, xác nhận thiếu helper và writer.
- [x] Thêm `stripHopByHopHeaders(headers: Buffer[]): Buffer[]`. Thu token từ **mọi** Connection trước khi lọc, bỏ OWS và so tên không phân biệt hoa thường. Loại thêm connection, keep-alive, proxy-authenticate, proxy-authorization, te, trailer, transfer-encoding, upgrade. Giữ thứ tự và bản sao các trường end-to-end lặp.
- [x] Thêm `forwardRequestHeaders(headers: Buffer[], remoteAddress: string, authority: string): Buffer[]`. Lưu Host gốc trước lọc. Nối IP thật sau chuỗi X-Forwarded-For còn hợp lệ, ghi đè X-Forwarded-Host bằng Host gốc nếu có, X-Forwarded-Proto bằng `http`, Host bằng authority, bọc IPv6 trong ngoặc vuông. Xóa giá trị cũ trước khi sinh lại. Không sửa `req.headers` dùng cho keep-alive phía client.
- [x] Thêm `encodeHTTPReq(req: HTTPReq): Buffer` cho request-line HTTP/1.1 và header hợp lệ, giữ byte URI, chặn CR/LF, kiểm tra giới hạn sau bổ sung header. `writeHTTPReq(conn: TCPConn, req: HTTPReq | Buffer, body: BodyReader): Promise<void>` (Buffer do `encodeRequestHead` kiểm tra trước khi connect) loại CL/TE cũ, tạo CL duy nhất nếu length ≥ 0 hoặc chunked nếu −1. Xác nhận số byte ghi đúng CL, lỗi nếu thiếu/thừa trong mảnh. Không ghi chunk kết thúc khi đọc lỗi.
- [x] Chia sẻ phần ghi từng mảnh với response khi cùng quy tắc. Giữ đọc trước chunk đầu của response và nhánh HTTP/1.0. Chạy lại hai file test, so byte chính xác cả payload nhị phân và `0\r\n\r\n`.

### M7.4 — Client HTTP/1.1 và quyền đóng socket

**Tạo** `src/proxy/client.ts`. **Sửa** `tests/upstream.test.ts`. Dùng API M7.1–3 và `cutHeaderBlock(buf: DynBuf, scanFrom?: number): Buffer | null`.

- [x] Dựng backend TCP trên `127.0.0.1:0`. Gửi 100, 103, 200 và prefix body cùng một lần, rồi lặp với delimiter bị chia. Ca treo, nhỏ giọt và 1xx lặp đều phải hết cùng deadline. Đếm socket mở, kiểm tra `close()` hai lần kể cả khi đang chờ read, số còn mở về 0.
- [x] Chạy `node --import tsx --test tests/upstream.test.ts`, xác nhận thiếu upstream client.
- [x] Định nghĩa `UpstreamNodeConfig` đúng SPEC §2.3 gồm id, host, port và weight tùy chọn. `UpstreamOptions` gồm `upstream: UpstreamNodeConfig` và bốn trường số `connectTimeoutMs`, `responseHeaderTimeoutMs`, `bodyIdleTimeoutMs`, `writeStallTimeoutMs`. Chỉ dùng một node.
- [x] Viết `readResponseHead(conn: TCPConn, buf: DynBuf, timeoutMs: number, signal?: AbortSignal): Promise<HTTPResHead>`. Bọc cả vòng bằng một `withTimeout`, đọc đệm trước, quét tiếp từ tối đa 3 byte trước ranh giới. Tiêu thụ 1xx trung gian, từ chối 101, chờ header cuối trong cùng hạn. Chuyển cả lỗi 413 của cutter thành BAD_RESPONSE, header dở gặp EOF thành PREMATURE_CLOSE.
- [x] Viết `requestUpstream(req: HTTPReq, body: BodyReader, options: UpstreamOptions, signal?: AbortSignal): Promise<HTTPRes>`. Connect → ghi hết request → đọc header cuối → chọn reader từ header gốc → trả body bọc socket. Gắn timeout ghi khi upload và idle khi đọc body, không chồng timer idle lên deadline header. Phân biệt lỗi từ `body.read()` phía client với lỗi ghi upstream.
- [x] Trước bàn giao, client TCP hủy và đợi đóng trong finally nếu bất kỳ bước nào lỗi. Sau bàn giao, `body.close()` dùng chung một promise, hủy socket trước khi chờ read đang treo, gỡ listener abort và chờ close thật. Kiểm tra signal cả trước lẫn ngay sau connect. Abort phải hủy ngay cả khi chưa có `HTTPRes`. Không đóng request reader do server quản lý.
- [x] Trong reader bọc socket, đổi lỗi framing thành BAD_RESPONSE, EOF sớm hoặc reset thành PREMATURE_CLOSE, quá hạn thành TIMEOUT. Chạy lại test client và xác nhận lỗi client gốc vẫn giữ nguyên. Không còn read treo hay rejection ngoài kiểm soát.

### M7.5 — Ghép reverse proxy vào origin

**Tạo** `src/proxy/reverse-proxy.ts`, `tests/proxy.test.ts`. **Sửa** [router.ts](../src/router.ts), [main.ts](../src/main.ts), [server.ts](../src/http/server.ts), [types.ts](../src/http/types.ts), [writer.ts](../src/http/writer.ts), [errors.ts](../src/core/errors.ts) và [package.json](../package.json) để đăng ký suite mới.

- [x] Dùng mock `node:http` để quan sát method, URL, rawHeaders và byte thực nhận. Dùng TCP thuần cho response bất thường và pipeline. Viết ca AC1, AC2 và các mã lỗi AC4 bên dưới. Kiểm tra `/apix` đi origin, `/api?q=1` khi strip thành `/?q=1`, `/api/a%2Fb?x=%FF` giữ nguyên byte query và escape.
- [x] Chạy `node --import tsx --test tests/proxy.test.ts tests/http.test.ts tests/lifecycle.test.ts`, xác nhận chưa có đường proxy.
- [x] Thêm `RequestContext` gồm `remoteAddress: string`, `bodyIdleTimeoutMs: number`, `writeStallTimeoutMs: number`. Mở rộng `route(req: HTTPReq, body: BodyReader, signal?: AbortSignal, context?: RequestContext): HTTPRes | Promise<HTTPRes>`. `serveClient` đưa IP thật và timeout vào handler, không đổi 3 tham số cũ hay chữ ký `createHTTPServer`.
- [x] Thêm `ProxyOptions` gồm `upstream: UpstreamNodeConfig`, `pathPrefix: string`, `stripPrefix?: boolean`, `connectTimeoutMs?: number`, `responseHeaderTimeoutMs?: number`. `createRouter(options: ProxyOptions): typeof route` kiểm tra host, port 1–65535, prefix và timer nguyên 1–2147483647 trước listen. Dùng `process.argv[3]` và `[4]` cho host/port, báo lỗi nếu chỉ có một. Giữ port listen ở `argv[2]`, prefix CLI `/api`, id `api`. Factory giữ cấu hình riêng cho mỗi server.
- [x] Thêm `reverseProxy(req: HTTPReq, body: BodyReader, options: ProxyOptions, context: RequestContext, signal?: AbortSignal): Promise<HTTPRes>`. Dùng URI dạng path, bỏ prefix theo cấu hình, không decode. Từ chối Expect bằng 417 và transfer coding request ngoài chunked đơn bằng 501 trước connect. Chuẩn hóa request theo M7.3, gọi M7.4, lọc header response trước khi trả. Nếu lọc lỗi, gọi close idempotent trong catch trước khi ném lại lỗi.
- [x] Mở rộng `encodeHTTPResp(res: HTTPRes, version?: string, method?: string): Buffer`, truyền method tại cả hai điểm encode. Với proxy HEAD/304, chỉ giữ CL metadata hợp lệ nếu có và còn sau lọc, không tự tạo CL 0. Với 1xx/204 bỏ CL và TE. `writeHTTPResp` không đọc hay ghi body hoặc chunk cuối cho các ca này. Giữ HEAD static, HEAD origin length −1 và HTTP/1.0 theo test cũ.
- [x] Tích hợp bảng lỗi bên dưới tại `serveClient`, bao gồm lỗi đọc trước chunk đầu. Chỉ gọi `httpRespCompress` cho origin. Giữ finally đóng reader, drain đúng lúc, thống kê origin và shutdown của Mốc 6.1. Chạy lại ba file trên cùng `tests/static.test.ts` và `tests/compression.test.ts`. Kiểm tra response gzip từ backend không bị nén lần nữa, response identity giữ nguyên byte.
- [x] Smoke CLI với backend origin cục bộ `npm start -- 9000` và proxy `npm start -- 1234 127.0.0.1 9000`. So status và payload của `curl.exe -i http://127.0.0.1:1234/api` với gọi thẳng backend. Dừng cả hai tiến trình sau kiểm tra.

| Tình huống | Kết quả quan sát |
|---|---|
| Client sai framing, quá giới hạn, hết hạn đọc upload | 400/413/408 theo origin, đóng upstream nếu đã mở. Header request sau chuẩn hóa vượt 8192 → 413. |
| CONNECT_FAILED, BAD_RESPONSE, PREMATURE_CLOSE hoặc lỗi socket upstream trước commit | Đúng một 502 Bad Gateway, body rỗng, Connection: close. |
| TIMEOUT upstream trước commit, kể cả chưa đủ header | Hủy upstream, đúng một 504 Gateway Timeout. Không cộng nhầm vào timeout đọc request của origin. |
| Backend trả mã lỗi HTTP hợp lệ | Chuyển nguyên status, reason và body theo framing. Không tự gọi lại backend. |
| Đã bắt đầu ghi header xuống client, sau đó gặp lỗi | Đóng cả hai phía, không thêm status line hay chunk kết thúc giả. Không xử lý request pipeline kế tiếp. |
| Client reset hoặc hết grace | Abort, dọn tài nguyên, không cố gửi lỗi. FIN chỉ đóng chiều gửi của client vẫn cho phép nhận response. |

### M7.6 — Bằng chứng nghiệm thu và hồi quy

**Sửa** `tests/proxy.test.ts` cho tải, reset và shutdown. Dùng `createHTTPServer`, router M7.5 và mock backend độc lập. Ghi kết quả vào phần nghiệm thu của kế hoạch này sau khi chạy.

- [x] Thêm test AC3, AC4. Dùng tín hiệu đồng bộ từ mock để xác nhận đã vào đúng pha trước khi pause/reset. Mỗi test đặt timeout hữu hạn. Dùng `t.after` hoặc finally đóng client, socket mock còn lại, listener server và timer ngay cả khi assertion thất bại. Kiểm tra số socket trước khi teardown cưỡng bức.
- [x] Thử CL vượt trần, CL + TE và header client sai, xác nhận số lần connect bằng 0. Thử chunk vượt trần sau khi đã kết nối và upload dừng giữa chừng, xác nhận 413/408 cùng sự kiện close ở backend. Thử backend trả chunk sai ngay mảnh đầu và sau một mảnh tốt, lần lượt nhận 502 và một response bị cắt. Kiểm tra FIN sau request vẫn nhận đủ response.
- [x] Chạy `node --import tsx --test tests/proxy.test.ts`. Nếu sai, sửa tại bước sở hữu hành vi tương ứng, chạy lại ca lỗi rồi toàn suite. Không nới ngưỡng hay bỏ assertion để đạt kết quả.
- [x] Kiểm tra từng hàng AC và ghi số đo thực tế, kể cả thời gian từ reset đến sự kiện close của backend.

| ID theo DoD Mốc 7 | Kịch bản và điều kiện pass |
|---|---|
| AC1 · Methods | GET, POST CL, POST chunked phân mảnh kèm trailer, PUT có payload, DELETE và HEAD. So method, URI, byte, framing hai phía. HEAD/204/304 hoàn tất khi mock chưa đóng, theo sau bằng GET cùng socket client. Thêm CL, chunked, EOF, HTTP/1.0 và 103 → 200. Mỗi lượt đúng 1 kết nối upstream mới. |
| AC2 · Headers | Kiểm tra tại backend XFF mới và nối chuỗi, XFH bằng Host gốc, XFP bằng http, Host theo backend. Cả hai chiều loại đủ 8 trường cố định và `x-secret-hop` kể cả nhiều dòng Connection. So raw wire để phân biệt framing/Connection do writer tạo mới. Giữ hai Set-Cookie độc lập. |
| AC3 · Streaming | Hai lượt độc lập, upload POST chunked **16 và 64 MiB** vào backend tiêu thụ dần và download GET **16 và 64 MiB** từ backend sinh dần. Dùng block 64 KiB đánh dấu offset, so từng byte theo offset tuyệt đối bất kể ranh giới mảnh, đủ 16.777.216 và 67.108.864 byte mỗi chiều. Không lưu toàn payload. Tạm dừng đầu nhận, xác minh đầu gửi chưa thể hoàn tất, mở lại và nhận đủ. Đo `process.memoryUsage.rss()` sau warm-up, lấy mẫu cả lúc chờ và khi truyền, ghi start/peak/delta mỗi chiều. ngưỡng tăng < 64 MiB mỗi lượt theo [test echo](../tests/http.test.ts). |
| AC4 · Lỗi và hủy | Backend đã đóng cổng → 502. Treo hoặc nhỏ giọt quá deadline → 504. Reset client sau 8 KiB download khi backend còn đang phát → mock thấy close trong ≤ 1 giây, trước timeout I/O, còn 0 socket. Kiểm tra thêm hủy khi upload/đợi header, shutdown hết grace, lỗi trước/sau commit, CL thiếu byte, chunk sai và abort lặp. Hai gauge origin về 0 sau shutdown. |

## Cổng kiểm chứng và hoàn tác

Từ `D:\web-server`, chạy tuần tự để tránh nhiễu RSS và đụng cổng. Chỉ báo VERIFIED cho Mốc 7 khi có đủ bằng chứng của cả bốn AC và hồi quy.

- [x] `npx tsc --noEmit` → exit 0, không có lỗi kiểu trong src và tests.
- [x] `rg -n 'node:https?|node:http2|\w+Sync\s*\(' src` → exit 1 nếu không có match. `rg -n 'Buffer\.concat\s*\(' src` → exit 1 nếu không có match, nếu có thì đọc từng vị trí và xác nhận không nằm trong vòng đọc. Lỗi công cụ không tính là pass.
- [x] `npm test` và `node --test` trên Node 24 → exit 0, đối chiếu số ca discovery với danh sách tường minh gồm 8 file cũ và 2 file mới. Ghi pass/fail/skip, không bỏ qua hồi quy 100 MiB, gzip, static, pipeline, deadline và lifecycle.
- [x] [Test SIGTERM](../tests/process.test.ts) có điều kiện skip sẵn trên Windows. Chạy lại toàn suite trên Linux/WSL với cùng source và lockfile, Node 24, `npm ci`, `npx tsc --noEmit`, `npm test`, `node --test` từ gốc bản sao sạch. Yêu cầu exit 0, 0 fail, 0 skip. Nếu chưa kiểm chứng đủ, báo PARTIALLY VERIFIED.
- [x] `git diff --check` → exit 0. Đối chiếu `git status --short` cả file mới. Báo baseline, file thay đổi, lệnh/cwd/exit, AC → evidence, số đo RSS, tình huống hủy, sai lệch và rủi ro còn lại.

**Không có migration.** Tắt proxy bằng cách bỏ hai tham số backend. Nếu cần hoàn tác mã, chỉ đảo diff Mốc 7 đã xác định theo baseline và chạy lại hồi quy Mốc 1–6.1. Giữ nguyên thay đổi ngoài phạm vi.

## Kết quả nghiệm thu ngày 14/12/2026

**VERIFIED · M7.1–M7.6.** Chủ dự án duyệt trực tiếp ngày 14/12/2026. Bản triển khai dùng `HTTPRes.source?: "origin" | "upstream"`, mặc định origin khi thiếu trường này. Chỉ router có cấu hình backend mới chuyển tiếp. Mỗi lượt dùng một DynBuf và socket upstream riêng. Không có thay đổi dependency, migration, commit hay deploy.

### Kiểm chứng

| Môi trường và thư mục | Lệnh | Exit | Bằng chứng |
|---|---|---:|---|
| Windows, `D:\web-server`, Node v24.15.0 | `npm test` trước khi sửa | 0 | 80 pass, 0 fail, 1 skip SIGTERM trên 81 ca cũ |
| Windows, cùng thư mục | `node --import tsx --test` với các file từng bước đã ghi ở M7.1–M7.6 | 0 sau sửa | M7.1 ban đầu 17/17, sau kiểm tra deadline 18/18. M7.2 23/23, M7.3 25/25, M7.4 ban đầu 7/7. M7.5 gồm proxy, http, lifecycle, static và compression đạt 55/55 tại bước tích hợp. M7.6 riêng proxy cuối cùng 14/14. |
| Windows, cùng thư mục | `npm ci --no-fund --no-audit`, `npx tsc --noEmit`, `npm test`, `node --test` | 0 từng lệnh | Hai lượt đều 105 pass, 0 fail, 1 skip SIGTERM theo điều kiện sẵn có. 25 test mới đều đạt. |
| WSL2 Linux 6.18.33.2, Node v24.15.0, bản sao sạch `/tmp/web7-SOi0NAqb/project` | `npm ci --offline --no-audit --no-fund`, `npx tsc --noEmit`, `npm test`, `node --test` | 0 từng lệnh | Hai lượt đều 106/106 pass, 0 skip, gồm SIGTERM và 81 test cũ. Cùng mã nguồn, fixtures, tsconfig và lockfile. Dùng thư mục tạm trong WSL vì Ubuntu đã đăng ký thiếu đĩa ảo. |
| Linux, cùng bản sao | `node --unhandled-rejections=strict --import tsx src/main.ts` với `9000` và `1234 127.0.0.1 9000`, `curl -fsSi` hai cổng với `/api` | 0 | Chạy trực tiếp lệnh của script start để gửi SIGTERM đúng PID. Cả hai trả 200, CL 13, toàn bộ response có cùng SHA-256. Hai tiến trình dừng sạch. |
| Windows, `D:\web-server` | Hai lệnh `rg` ở cổng kiểm chứng, `git diff --check` | 1, 1, 0 | Không có module HTTP bị cấm, lời gọi Sync hay Buffer.concat trong src. Git chỉ cảnh báo chuyển LF sang CRLF. |

Các ca test gọi API mới đã thất bại trước khi có implementation (exit 1). Review độc lập và test bổ sung xác nhận ba lỗi trước sửa, gồm header sau khi sinh lại framing vượt 8192, lỗi từ reader upload bị đổi nguồn và deadline hết trước khi callback timer chạy. Sau sửa, cả ba ca và hai suite toàn phần đều đạt.

### Đối chiếu tiêu chí

- **AC1 đạt.** Sáu trường hợp method/framing, giữ và cắt prefix, query, phân mảnh upload, pipeline, 1xx, HEAD, 204, 304, CL, chunked và EOF. Một kết nối backend mỗi lượt. FIN sau request vẫn nhận đủ response.
- **AC2 đạt.** Quan sát header tại backend và client, kể cả Connection lặp chỉ định XFF và framing. Dữ liệu identity và gzip từ backend khớp từng byte. Không ghi đè Host gốc trong X-Forwarded-Host.
- **AC3 đạt.** Bảng dưới là từng lượt `npm test` cuối. Mỗi chiều warm-up 4 MiB, sau đó truyền 16 và 64 MiB. Đếm đủ payload và so từng byte theo offset. Đầu gửi ngừng tiến triển ít nhất 100 ms khi tạm dừng đầu nhận, sau đó truyền hết. RSS đo chung mock, proxy và client bằng `process.memoryUsage.rss()` sau mỗi mảnh và mỗi 10 ms.
- **AC4 đạt.** Từ chối kết nối → 502, treo header → 504. Khi reset trong lúc download, upload chờ byte và chờ header, thời gian quan sát backend đóng lần lượt là 13,9 / 16,3 / 11,2 ms trên Windows và 5,1 / 5,6 / 5,7 ms trên Linux. Mock còn 0 socket. Lỗi sau khi đã ghi header không sinh status thứ hai. Shutdown đưa cả hai gauge về 0.

| Hệ điều hành | Chiều và MiB | Byte đã gửi khi bị chặn | RSS đầu (byte) | Đỉnh (byte) | Tăng (byte) | Tăng (MiB) |
|---|---|---:|---:|---:|---:|---:|
| Windows | Upload 16 | 655360 | 73469952 | 86802432 | 13332480 | 12.71 |
| Windows | Upload 64 | 720896 | 80429056 | 99799040 | 19369984 | 18.47 |
| Windows | Download 16 | 983040 | 85917696 | 123441152 | 37523456 | 35.79 |
| Windows | Download 64 | 917504 | 95232000 | 130535424 | 35303424 | 33.67 |
| Linux | Upload 16 | 6750208 | 112730112 | 139763712 | 27033600 | 25.78 |
| Linux | Upload 64 | 6750208 | 139763712 | 165179392 | 25415680 | 24.24 |
| Linux | Download 16 | 9371648 | 165310464 | 166289408 | 978944 | 0.93 |
| Linux | Download 64 | 9371648 | 166420480 | 194211840 | 27791360 | 26.50 |

**Giới hạn phép đo.** RSS phụ thuộc bộ cấp phát, GC và buffer TCP của cả ba vai trò. Mức tăng dưới 64 MiB ở mọi lượt. Hai kích thước cho thấy mức tăng thực đo, không đủ để suy ra quy luật tăng trưởng. Bộ nhớ phụ trợ bị chặn theo thiết kế do chờ ghi xong trước khi đọc mảnh kế tiếp.

**Giới hạn vận hành.** Khi backend ngừng đọc và buffer nhận phía proxy đầy, Node có thể chưa phát error/close ngay khi client reset. Proxy hủy ngay khi nhận được tín hiệu hoặc khi hết hạn ghi (mặc định 15000 ms nếu không tiến triển). Test riêng với write timeout 500 ms ghi nhận dọn sau 426,1 ms trên Windows và 427,7 ms trên Linux. Với shutdown grace 50 ms, tương ứng 78,0 và 56,5 ms. Không đọc thêm vô hạn để dò reset. Upload phải hoàn tất trước khi đọc response. Chưa thử tải dài hạn hay backend ngoài loopback.
