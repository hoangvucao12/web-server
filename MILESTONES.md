# MILESTONES.md — Lộ trình bàn giao và tiêu chí nghiệm thu

Dự án có 8 mốc chính và Mốc 6.1 cho origin server. Thứ tự bàn giao ở cuối lộ trình là 6 → 6.1 → 7 → 8. Mỗi mốc cần đạt *Definition of Done* trước khi chuyển tiếp.

| Mốc | Tên Mốc Thực hiện | Trọng tâm Kỹ thuật |
|---|---|---|
| **Mốc 1** | Lớp Lõi TCP Bất đồng bộ & Cơ chế Backpressure | `TCPConn`, `pause`/`resume`, tránh OOM & Race Condition |
| **Mốc 2** | Bộ đệm Động & Phân tách Thông điệp trên Luồng Byte | `DynBuf`, *Deferred Compaction* $O(1)$, *Pipelining* |
| **Mốc 3** | HTTP/1.1 Server Cơ bản, Keep-Alive & Streaming Body | Header Parser, `BodyReader`, RAM $O(1)$, `TCP_NODELAY` |
| **Mốc 4** | Nội dung Động & Chunked Transfer Encoding | Chunked 2 chiều (hex), `AsyncGenerator`, `/stream` |
| **Mốc 5** | Phục vụ File Tĩnh & Quản lý Tài nguyên An toàn | `fs/promises`, chống *Path Traversal*, Zero FD Leak |
| **Mốc 6** | Nén HTTP (`gzip`) & Tích hợp Node.js Stream API | Cầu nối `BodyReader` $\leftrightarrow$ `Readable`/`zlib`, `Vary` |
| **Mốc 6.1** | Vòng đời kết nối và baseline HTTP/1.1 | Shutdown, deadline, admission, giới hạn body, thống kê và tải một tiến trình |
| **Mốc 7** | HTTP/1.1 Upstream Client & L7 Reverse Proxy | HTTP Response Parser, Streaming Proxy, Hop-by-Hop Headers |
| **Mốc 8** | Load Balancer, Health Check, Failover & Upstream Pool | RR/WRR/LeastConn, Active/Passive Check, Keep-Alive Pool, Graceful Shutdown |

---

## Mốc 1: Lớp Lõi TCP Bất đồng bộ & Cơ chế Backpressure

* **Mục tiêu:** Bọc API sự kiện của `node:net` sang `Promise` để đảm bảo thứ tự đọc/ghi tuần tự trên mỗi kết nối (chống *race condition*) và tạo *backpressure* tự nhiên (chống tràn RAM khi client đọc chậm).
* **Deliverables:**
  * `src/core/tcp.ts`: Cài đặt `TCPConn`, `soInit(socket)`, `soRead(conn)`, `soWrite(conn, data)`.
  * Tạo TCP Server với `{ pauseOnConnect: true, noDelay: true }`.
  * Trong sự kiện `'data'`: gọi ngay `socket.pause()` trước khi `resolve(data)`. Lưu lại trạng thái cho hai sự kiện không thể pause là `'end'` (`conn.ended = true`) và `'error'` (`conn.err = err`).
  * Chạy thử nghiệm TCP Echo Server với cấu trúc `try / catch / finally { socket.destroy(); }`.
* **Biên lỗi cần xử lý:**
  * `'end'` hoặc `'error'` bắn ra trước khi gọi `soRead()` → lần gọi `soRead()` sau đó phải lập tức trả `Buffer.alloc(0)` hoặc reject lỗi (không treo Promise).
  * Assert cấm gọi đồng thời 2 `soRead()` trên cùng 1 `TCPConn`.
* **Definition of Done & Kịch bản Kiểm thử:**
  * Test đa kết nối đồng thời: mở 5 client song song gửi/nhận dữ liệu không chặn lẫn nhau.
  * Test EOF sớm và lỗi mạng đột ngột: server đóng socket sạch, không unhandled rejection.
  * Test Backpressure: client ngừng đọc trong khi server cố ghi dữ liệu lớn → `await soWrite()` tạm dừng tương ứng khi OS send buffer đầy, bộ nhớ tiến trình Node.js không tăng vô hạn.

---

## Mốc 2: Bộ đệm Động & Phân tách Thông điệp trên Luồng Byte

* **Mục tiêu:** Cắt dòng byte TCP liên tục thành các thông điệp hoàn chỉnh, xử lý trơn tru cả dữ liệu bị phân mảnh từng byte lẫn *Pipelined Requests*, đồng thời đạt độ phức tạp phân bổ $O(1)$ ở cả hai đầu bộ đệm.
* **Deliverables:**
  * `src/core/buffer.ts`: Cài đặt `DynBuf`, `bufPush(buf, data)` (nhân đôi `capacity` theo lũy thừa của 2, tối thiểu 32 bytes), `bufPop(buf, len)`, `bufView(buf)` (trả về `subarray` của phần dữ liệu hợp lệ hiện tại).
  * Cài đặt **Deferred Compaction** trong `bufPop`: tăng `buf.offset += len`, giảm `buf.length -= len`; chỉ dời dữ liệu về vị trí `0` bằng `copyWithin()` khi `buf.offset >= buf.data.length / 2` (hoặc đặt `offset = 0` ngay khi `buf.length === 0`).
  * Cài đặt thử nghiệm giao thức phân tách bằng `'\n'` (`quit\n` → trả `Bye.\n` và đóng socket; các thông điệp khác → `Echo: <msg>\n`).
* **Biên lỗi cần xử lý:**
  * Luôn gọi `cutMessage(buf)` **trước** `await soRead(conn)` để không làm treo pipelined requests nằm sẵn trong buffer.
  * Dữ liệu trả ra từ `cutMessage` phải được sao chép độc lập (`Buffer.from(...)`) để không bị `bufPop` / `copyWithin` ghi đè.
* **Definition of Done & Kịch bản Kiểm thử:**
  * Unit test `DynBuf`: thực hiện 50.000 lượt push/pop xen kẽ — kiểm chứng dữ liệu chính xác 100% và thời gian chạy nhỏ (không suy thoái $O(n^2)$).
  * Test phân mảnh: gửi từng 1 byte một của chuỗi `"hello\n"` cách nhau vài ms → server vẫn ghép đủ và echo đúng.
  * Test Pipelining: gửi 1 cục duy nhất `"msg1\nmsg2\nquit\n"` → nhận đủ 3 phản hồi `Echo: msg1\n`, `Echo: msg2\n`, `Bye.\n` rồi đóng kết nối.

---

## Mốc 3: HTTP/1.1 Server Cơ bản, Keep-Alive & Streaming Body ($O(1)$ RAM)

* **Mục tiêu:** Xây dựng bộ khung HTTP/1.1 Server chuẩn RFC ở mức cơ bản, hỗ trợ Keep-Alive, Pipelining, chống HTTP Request Smuggling, và stream body kích thước lớn với bộ nhớ hằng số.
* **Deliverables:**
  * `src/core/errors.ts`: Lớp `HTTPError` và bảng status reason phrases chuẩn (`200`, `400`, `403`, `404`, `413`, `500`, `501`, `502`, `503`, `504`).
  * `src/http/types.ts` & `src/http/headers.ts`: `HTTPReq`, `HTTPRes`, `BodyReader`, `fieldGet`, `fieldGetAll`, `fieldDelete`, `validateHeader`.
  * `src/http/parser.ts`: `cutHeaderBlock(buf)` (tìm `\r\n\r\n`, áp giới hạn `kMaxHeaderLen = 8192` → `413`), `parseHTTPReq(data)` (validate request-line và header fields → `400`).
  * `src/http/body.ts`: `readerFromReq`, `readerFromConnLength` (đọc đi qua `DynBuf`), `readerFromMemory`.
  * `src/http/writer.ts`: `encodeHTTPResp` (gom toàn bộ status-line + header thành 1 `Buffer` duy nhất trước khi `soWrite`), `writeHTTPResp`.
  * `src/http/server.ts` & `src/router.ts`: `serveClient` (phân biệt EOF sạch vs `400 Unexpected EOF`, đóng nếu HTTP/1.0, **xả cạn request body thừa** sau mỗi request, luôn gọi `res.body.close?.()` trong `finally`), route `/echo` và route mặc định `"hello world.\n"`.
* **Biên lỗi cần xử lý:**
  * Từ chối `400` với `GET`/`HEAD` có body, xung đột `Content-Length` + `Transfer-Encoding`, hoặc header chứa `\r`/`\n`.
  * Đọc body luôn giữ nguyên byte thừa phía sau `Content-Length` trong `DynBuf` cho pipelined request kế tiếp.
* **Definition of Done & Kịch bản Kiểm thử:**
  * `curl -i http://127.0.0.1:1234/` trả đúng `HTTP/1.1 200 OK` và `Content-Length`.
  * Test streaming file lớn (ví dụ 100 MB sinh động trong test) qua `POST /echo`: SHA-256 đầu ra khớp 100% đầu vào, bộ nhớ RSS giữ ổn định.
  * Test Keep-Alive + Drain body: gửi 2 request liên tiếp trên 1 socket, request 1 là `POST /` có 10 KB body (handler không đọc) → request 2 (`GET /`) vẫn trả `200 OK` sạch sẽ.
  * Test bảo mật: header > 8 KB → `413`; gửi đồng thời `Content-Length` và `Transfer-Encoding` → `400`.

---

## Mốc 4: Nội dung Động & Chunked Transfer Encoding (Streaming 2 chiều)

* **Mục tiêu:** Hoàn thiện hoàn toàn `Transfer-Encoding: chunked` ở cả chiều đọc Request và chiều ghi Response, đồng thời hỗ trợ sinh nội dung động dạng luồng bằng `AsyncGenerator`.
* **Deliverables:**
  * `src/http/writer.ts`: Khi `resp.body.length < 0`, tự động gắn `Transfer-Encoding: chunked` (không gắn `Content-Length`), bọc từng mảnh đọc được thành `<hex-len>\r\n<data>\r\n` và kết thúc bằng `0\r\n\r\n`.
  * `src/http/body.ts`:
    * `readerFromChunked(conn, buf)`: Parse kích thước chunk hệ thập lục phân (hỗ trợ bỏ qua `;ext` nếu có), đọc đủ số byte của từng chunk đi qua `DynBuf`, xác thực `\r\n` sau mỗi chunk, dừng ở chunk `0` và tiêu thụ hết trailer/CRLF kết thúc.
    * `readerFromGenerator(gen: AsyncGenerator<Buffer>): BodyReader`: `length = -1`, `read()` kéo từng mảnh bằng `gen.next()`, `close()` gọi `gen.return(undefined)` để giải phóng generator khi client hủy kết nối sớm.
  * `src/router.ts`: Thêm endpoint `/stream` dùng `async function*` phát từng dòng dữ liệu theo thời gian thực.
* **Biên lỗi cần xử lý:**
  * Dòng kích thước chunk bị quá dài hoặc không phải chuỗi hex hợp lệ → `HTTPError(400, ...)`.
  * Gặp EOF trước khi thấy chunk `0\r\n\r\n` → báo lỗi `Unexpected EOF`.
  * Giữ nguyên phần byte của pipelined request nằm ngay sau `0\r\n\r\n` trong `DynBuf`.
* **Definition of Done & Kịch bản Kiểm thử:**
  * `curl -N -i http://127.0.0.1:1234/stream` hiển thị `Transfer-Encoding: chunked` và in dần từng dòng theo thời gian thực.
  * Test gửi request dạng chunked lớn vào `/echo` (có kiểm thử trường hợp chunk header bị cắt đôi giữa các lần gửi TCP): dữ liệu trả về khớp 100% SHA-256.
  * Test Keep-Alive sau request chunked: gửi request 1 dùng chunked + request 2 dùng `GET /` trên cùng 1 TCP socket → cả 2 đều trả `200 OK`.
  * Test hủy sớm `/stream`: client đóng socket giữa chừng → khối `finally` bên trong `AsyncGenerator` được thực thi ngay lập tức.

---

## Mốc 5: Phục vụ File Tĩnh & Quản lý Tài nguyên Hệ điều hành An toàn

* **Mục tiêu:** Xây dựng Static File Server an toàn với `node:fs/promises`, chặn triệt để lỗ hổng *Path Traversal* và bảo đảm **0 rò rỉ File Descriptor** trong mọi kịch bản lỗi.
* **Deliverables:**
  * `src/features/static.ts`:
    * Chuẩn hóa URI: tách bỏ query string, decode percent-encoding an toàn (trả `400` nếu chuỗi `%` hỏng hoặc chứa null byte `\0`), giải đường dẫn bằng `path.resolve` và xác nhận đường dẫn đích nằm nghiêm ngặt bên trong thư mục gốc `public/`.
    * Mở file bằng `fs.open(filePath, "r")` rồi gọi `fp.stat()` (tránh *TOCTOU race condition*). Nếu không tồn tại → `404`; nếu là thư mục → thử `index.html` hoặc trả `403`/`404`.
    * Cài đặt `readerFromStaticFile(fp, size)`: `length = size`, đọc từng khúc 64 KB bằng `fp.read()`, `close()` đóng `fp.close()` đúng 1 lần (idempotent).
    * Ánh xạ `Content-Type` theo phần mở rộng (`.html`, `.css`, `.js`, `.json`, `.txt`, `.svg`, `.png`, `.jpg`, `.wasm`, mặc định `application/octet-stream`).
    * Hỗ trợ method `HEAD` trên `/static/*` (trả đủ `Content-Length` và `Content-Type`, đóng `FileHandle` ngay lập tức, không gửi body).
* **Biên lỗi cần xử lý:**
  * Đường dẫn độc hại: `/static/../../package.json`, `/static/%2e%2e/%2e%2e/package.json`, `/static/..%5cpackage.json`, đường dẫn chứa `\0`.
  * Lỗi xảy ra giữa lúc `fs.open` thành công nhưng `fp.stat` hoặc bước sau bị lỗi → phải đóng `fp` ngay trong `catch`/`finally`.
* **Definition of Done & Kịch bản Kiểm thử:**
  * Tải các file HTML/JSON/nhị phân lớn qua `/static/*`: khớp 100% mã băm, đúng `Content-Type` và `Content-Length`.
  * `HEAD /static/index.html` trả đúng header nhưng 0 byte body.
  * Bộ test bảo mật Path Traversal với tối thiểu 5 payload biến thể đều bị chặn (`400`/`403`/`404`).
  * **FD Leak Stress Test:** Dùng instrument/counter theo dõi mở/đóng `FileHandle` qua 200 lượt tải file lớn bị client hủy socket đột ngột sau 8 KB đầu tiên → số handle đang mở sau test phải bằng chính xác `0`.

---

## Mốc 6: Nén HTTP (`gzip`) & Tích hợp Node.js Stream API

* **Mục tiêu:** Xây cầu nối hai chiều chuẩn xác giữa `BodyReader` tự viết và **Node.js Stream API**, từ đó áp dụng nén `gzip` động với backpressure xuyên suốt và không rò rỉ tài nguyên.
* **Deliverables:**
  * `src/features/stream-bridge.ts`:
    * `bodyReaderToReadable(reader: BodyReader): Readable`: Nối `_read()` kéo dữ liệu từ `reader.read()` theo nhu cầu (*pull-based*), push `null` khi EOF, và nối `_destroy()` gọi `reader.close?.()`.
    * `readableToBodyReader(stream: Readable, length?: number): BodyReader`: Chuyển Node.js `Readable` stream ngược thành `BodyReader` đảm bảo tôn trọng backpressure và cài đặt `close()` hủy stream an toàn.
  * `src/features/compression.ts`:
    * Phân tích header `Accept-Encoding` (hỗ trợ danh sách phân tách dấu phẩy và trọng số `;q=`, từ chối nếu `gzip;q=0`).
    * Bộ lọc `httpRespCompress(req, res)`: chỉ nén khi `req.method !== "HEAD"`, `res.code === 200`, chưa có `Content-Encoding`, và `Content-Type` thuộc nhóm đáng nén (`text/*`, `application/json`, `application/javascript`, `image/svg+xml`).
    * Nối `bodyReaderToReadable(res.body)` qua `zlib.createGzip()` (dùng `stream.pipeline` hoặc nối lỗi 2 chiều chặt chẽ) rồi bọc lại bằng `readableToBodyReader(..., -1)`.
    * Gắn `Content-Encoding: gzip`, `Vary: Accept-Encoding`, và gỡ bỏ `Content-Length` cũ để tầng writer tự chuyển sang `Transfer-Encoding: chunked`.
* **Biên lỗi cần xử lý:**
  * Client ngắt kết nối giữa chừng khi đang nén một file tĩnh lớn → `close()` phải hủy cả `gzip` stream lẫn đóng `FileHandle` của file gốc (0 FD leak).
  * Không nén lại các định dạng vốn đã nén (`.png`, `.jpg`, `.zip`, `.gz`).
* **Definition of Done & Kịch bản Kiểm thử:**
  * `curl -i -H "Accept-Encoding: gzip" http://127.0.0.1:1234/static/large.txt --output - | gunzip | sha256sum` khớp 100% file gốc; kích thước truyền thực tế giảm rõ rệt; có đủ `Content-Encoding: gzip`, `Transfer-Encoding: chunked`, `Vary: Accept-Encoding`.
  * Yêu cầu không có `Accept-Encoding: gzip` trả dữ liệu thô kèm `Content-Length`.
  * Yêu cầu tải `.png` có `Accept-Encoding: gzip` không bị nén lại.
  * Test hủy kết nối giữa chừng khi đang nén file tĩnh lớn: RAM ổn định và số `FileHandle` mở còn lại về `0`.

---

## Mốc 6.1 — Vận hành origin server và đo baseline

Hợp đồng hành vi tại mục 3.6 của [SPEC](SPEC.md). Chi tiết công việc và quy trình đo tại [kế hoạch Mốc 6.1](plans/moc-06-1-origin-lifecycle.md).

| Tiêu chí nghiệm thu | Bằng chứng cần bàn giao |
|---|---|
| Shutdown có deadline, chặn request pipeline tiếp theo, hủy và đóng tài nguyên khi hết hạn | Test socket thật, gzip/file/generator, gọi shutdown đồng thời và test tiến trình |
| Deadline theo năm giai đoạn, phân biệt dữ liệu đệm, thời gian chờ mạng và backpressure | Test deadline header cố định, body/drain bị treo, client ngừng đọc và client hoạt động bình thường |
| Giới hạn admission, body và số request/kết nối | Test quá tải, khôi phục slot, biên Content-Length/chunked, lỗi trước/sau commit và hồi quy echo 100 MiB |
| Bộ đếm nhất quán, cô lập lỗi request, lỗi fatal kết thúc tiến trình | Snapshot trước/sau từng tình huống và exit code của tiến trình con |
| Baseline một tiến trình và tương thích runtime | Báo cáo ba workload, dữ liệu thô, cấu hình có thể chạy lại, giới hạn thực đo và suite trên Node 24 cùng Node 20 |

---

## Mốc 7: HTTP/1.1 Upstream Client & L7 Reverse Proxy (Streaming Forwarding)

* **Mục tiêu:** Mở rộng từ Origin Server thành **L7 Reverse Proxy** bằng cách tự viết HTTP/1.1 Client trên TCP thuần (`node:net`), hỗ trợ chuyển tiếp streaming cả chiều lên lẫn chiều xuống mà vẫn giữ bộ nhớ $O(1)$.
* **Deliverables:**
  * `src/core/tcp.ts`: Bổ sung `soConnect(host, port, timeoutMs)` trả về `TCPConn` (tắt Nagle `noDelay: true`, bật sẵn cơ chế pause trước khi đọc để khớp `soInit`), cùng helper `withTimeout` cho thao tác đọc header có hạn mức thời gian.
  * `src/http/parser.ts`: Bổ sung `parseHTTPRes(data)` để parse `status-line` (`HTTP/1.x CODE REASON`) và response headers từ upstream.
  * `src/http/body.ts`: Bổ sung `readerFromEOF(conn, buf)` và `readerFromRes(conn, buf, reqMethod, res)` tuân đúng luật RFC 9112 (nhận diện chính xác `HEAD`, `1xx`, `204`, `304`, `chunked`, `Content-Length`, và đọc tới `EOF`).
  * `src/http/writer.ts`: Bổ sung `encodeHTTPReq(req)` và `writeHTTPReq(conn, req, body)` (tự xử lý cả `Content-Length` lẫn `Transfer-Encoding: chunked` khi đẩy request body xuống upstream).
  * `src/http/headers.ts`: Bổ sung `stripHopByHopHeaders(headers)` (xóa danh sách cố định + các header liệt kê trong `Connection`) và cập nhật `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`.
  * `src/proxy/client.ts` & `src/proxy/reverse-proxy.ts`: Thực hiện luồng proxy hoàn chỉnh: nhận `req` + `reqBody` → làm sạch & bổ sung forwarding headers → kết nối upstream → stream request body xuống upstream → đọc response header (kèm `responseHeaderTimeoutMs`) → làm sạch hop-by-hop response headers → trả về `HTTPRes` có `body` đọc thẳng từ upstream socket (gắn `close()` đóng/trả kết nối upstream).
* **Biên lỗi cần xử lý:**
  * Upstream chết hoặc từ chối kết nối (`ECONNREFUSED`) → trả `502 Bad Gateway`.
  * Upstream treo không trả response header trong `responseHeaderTimeoutMs` → hủy socket upstream và trả `504 Gateway Timeout`.
  * Client ngắt kết nối giữa chừng khi đang stream response lớn từ upstream → lập tức đóng socket upstream (tránh upstream tốn tài nguyên vô ích và tránh rò rỉ socket).
  * Upstream trả `204 No Content` hoặc `304 Not Modified` → không đứng treo chờ đọc body.
* **Definition of Done & Kịch bản Kiểm thử:**
  * Dùng mock upstream server trong `tests/` kiểm chứng proxy đầy đủ các method `GET`, `POST` (có `Content-Length` và `chunked`), `PUT`, `DELETE`, `HEAD`.
  * Kiểm chứng `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` xuất hiện chính xác ở backend và các *hop-by-hop headers* (kể cả custom header nằm trong `Connection: keep-alive, x-secret-hop`) bị gỡ bỏ hoàn toàn.
  * Test streaming proxy payload lớn (50 MB+) ở cả chiều upload và download: dữ liệu khớp 100%, bộ nhớ RSS ổn định.
  * Test timeout upstream → trả `504`; test upstream tắt → trả `502`; test client hủy ngang → socket upstream được đóng ngay.

---

## Mốc 8: Load Balancer, Health Check, Failover & Upstream Keep-Alive Pool

* **Mục tiêu:** Nâng cấp Reverse Proxy thành **L7 Load Balancer hoàn chỉnh** có khả năng phân phối tải thông minh, tự động phát hiện và cách ly backend chết, chuyển dự phòng an toàn theo nguyên lý *Idempotence*, tái sử dụng kết nối TCP tới backend và tắt server êm ái (*Graceful Shutdown*).
* **Deliverables:**
  * `src/proxy/load-balancer.ts`: Cài đặt 3 chiến lược điều phối trên danh sách `UpstreamNodeState` khỏe mạnh:
    * **Round-Robin (`round-robin`):** Xoay vòng đều qua các node đang `healthy`.
    * **Weighted Round-Robin (`weighted-round-robin`):** Phân bổ tỉ lệ chính xác theo `weight` (ưu tiên thuật toán *Smooth Weighted Round-Robin* kiểu NGINX để không dồn cục lưu lượng).
    * **Least Connections (`least-connections`):** Chọn node đang có `activeConnections` nhỏ nhất (tăng khi bắt đầu request, giảm trong khối `finally` khi hoàn tất/lỗi).
  * `src/proxy/health-check.ts`:
    * **Active Health Check:** Chạy định kỳ gửi `GET <healthCheck.path>` bằng chính HTTP/1.1 Upstream Client (Mốc 7) tới từng backend; cập nhật trạng thái dựa trên `unhealthyThreshold` và `healthyThreshold`. Cung cấp hàm `stop()` để dọn sạch timer khi shutdown.
    * **Passive Health Check:** Khi một request thực tế gặp `CONNECT_FAILED` hoặc `TIMEOUT`, tăng bộ đếm lỗi và tạm đánh dấu node không khả dụng trong `passiveCooldownMs`.
  * `src/proxy/pool.ts`:
    * Cài đặt **Upstream Keep-Alive Connection Pool** quản lý kết nối rảnh theo từng `upstream.id`.
    * Giới hạn `maxIdlePerUpstream`, tự động đóng socket rảnh quá `idleTimeoutMs`, và xóa ngay socket khỏi pool nếu socket bắn `'close'`/`'end'`/`'error'` trong lúc đang nằm rảnh.
    * Chỉ trả kết nối về pool khi: upstream không gửi `Connection: close`, response body đã được đọc cạn hoàn toàn (`EOF`), và không có lỗi xảy ra.
  * **Failover an toàn trong `src/proxy/reverse-proxy.ts`:**
    * Tích hợp chọn node từ Load Balancer, mượn kết nối từ Pool, và tự động retry sang node khác (tối đa `maxRetries`) tuân thủ tuyệt đối luật **Idempotence** trong `SPEC.md` mục 3.5.
    * Nếu toàn bộ upstream đều `unhealthy` → trả `503 Service Unavailable`.
  * **Graceful Shutdown (`src/http/server.ts` & `src/main.ts`):**
  * Mở rộng cơ chế shutdown đã nghiệm thu ở Mốc 6.1. Khi bắt đầu drain, dừng timer Health Check và đóng socket rảnh trong Upstream Pool. Cho request đang chạy dùng phần thời hạn còn lại, đóng cả upstream đang dùng khi hết hạn và kiểm tra tiến trình thoát sạch.
* **Biên lỗi cần xử lý:**
  * **Stale Keep-Alive Socket Race:** Lấy ra một socket từ pool nhưng backend vừa kịp đóng nó đúng lúc ta bắt đầu ghi → tự động loại bỏ socket chết đó và mở kết nối mới (không báo lỗi giả `502` cho client).
  * **Non-Idempotent Retry Protection:** Tuyệt đối không tự động gửi lại request `POST` nếu đã đẩy byte sang backend trước khi backend bị timeout giữa chừng.
  * Không để sót bất kỳ `setInterval` / `setTimeout` hay socket rảnh nào khiến tiến trình Node.js bị treo khi thoát test hoặc nhận `SIGTERM`.
* **Definition of Done & Kịch bản Kiểm thử:**
  * **Test 3 chiến lược Load Balancing** với 3 mock backend:
    * `round-robin`: 30 request chia đều 10–10–10.
    * `weighted-round-robin` (weight `3:2:1`): 60 request chia chính xác 30–20–10 và phân bổ xen kẽ mượt.
    * `least-connections`: Backend 1 cố tình xử lý chậm 300ms → các request đến sau tự động dồn sang Backend 2 & 3 đang rảnh.
  * **Test Active & Passive Health Check + Failover:**
    * Tắt đột ngột Backend 1 giữa lúc chạy tải → Passive Health Check lập tức failover request sang Backend 2 (client vẫn nhận `200 OK`, 0 lỗi).
    * Bật lại Backend 1 → Active Health Check tự động phát hiện khỏe lại sau `healthyThreshold` lần probe và đưa Backend 1 trở lại vòng phục vụ.
    * Tắt toàn bộ backend → Proxy trả `503 Service Unavailable`.
  * **Test Idempotence Safety:** Mock backend nhận `POST /pay`, ghi nhận đã xử lý rồi cố tình delay quá timeout → xác nhận Proxy trả `504` và **chỉ gọi backend đúng 1 lần** (không retry mù quáng).
  * **Test Upstream Keep-Alive Pool:** Gửi 20 request tuần tự tới cùng 1 backend → kiểm chứng số kết nối TCP thực sự mở tới backend bằng `1` (tái sử dụng 100%). Test thêm kịch bản stale socket (backend tự đóng kết nối rảnh) → request tiếp theo tự phục hồi và vẫn trả `200 OK`.
  * **Test Graceful Shutdown:** Gửi tín hiệu dừng khi đang có 1 request mất 200ms đang chạy → request đó vẫn hoàn tất trả `200 OK`, sau đó server đóng sạch toàn bộ timer và pool, tiến trình thoát với exit code `0`.
