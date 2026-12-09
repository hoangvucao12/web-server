# AGENTS.md — Luật Dự án & Quy trình Thực thi cho AI Agent

## 1. Tổng quan Dự án

Dự án này xây dựng một **HTTP/1.1 Web Server tích hợp L7 Reverse Proxy & Load Balancer** từ con số 0 bằng **Node.js thuần và TypeScript**, bắt đầu trực tiếp từ tầng TCP socket (`node:net`).

Hệ thống hoàn chỉnh sẽ đáp ứng đầy đủ các năng lực thực chiến của một máy chủ web hiện đại (tương tự một phiên bản thu gọn của NGINX):
* **Core TCP & HTTP/1.1 Server:** Hỗ trợ đồng thời nhiều kết nối, *Keep-Alive*, *Pipelining*, kiểm soát *Backpressure* và streaming với bộ nhớ phụ trợ $O(1)$ theo kích thước payload. Mốc 6.1 áp dụng giới hạn cấu hình được cho request body.
* **Dynamic Streaming:** Hỗ trợ truyền phát hai chiều qua `Transfer-Encoding: chunked` và `AsyncGenerator`.
* **Static File Server:** Phục vụ tệp tĩnh an toàn (chống *Path Traversal*), quản lý chặt vòng đời *File Descriptor* (không rò rỉ tài nguyên).
* **HTTP Compression & Stream Bridge:** Nén phản hồi bằng `gzip` và kết nối hai chiều an toàn giữa `BodyReader` tự viết với **Node.js Stream API**.
* **L7 Reverse Proxy & Load Balancer:** Tự cài đặt HTTP/1.1 Upstream Client từ TCP thuần, chuyển tiếp luồng dữ liệu (*streaming forwarding*), làm sạch *hop-by-hop headers*, cân bằng tải (*Round-Robin*, *Weighted Round-Robin*, *Least Connections*), kiểm tra sức khỏe (*Active/Passive Health Check*), *Failover* tôn trọng tính lũy đẳng (*Idempotence*), và tái sử dụng kết nối với *Upstream Keep-Alive Pool*.

---

## 2. Ràng buộc Kỹ thuật Bắt buộc (Hard Constraints)

AI Agent **bắt buộc phải tuân thủ tuyệt đối** các quy tắc sau trong suốt quá trình lập kế hoạch, viết code và kiểm thử:

| Hạng mục | Quy định bắt buộc |
|---|---|
| **Runtime & Ngôn ngữ** | Node.js LTS (v20+), TypeScript với `"strict": true`, `"noUncheckedIndexedAccess": true`. |
| **Runtime Dependencies** | **0 thư viện bên thứ ba ở runtime.** Chỉ dùng devDependencies tối thiểu cho biên dịch (`typescript`, `@types/node`, `tsx`). Dùng bộ test tích hợp sẵn `node:test` và `node:assert/strict`. |
| **Module Node.js được phép** | `node:net`, `node:fs/promises`, `node:path`, `node:stream`, `node:zlib`, `node:assert`, `node:test`. |
| **Module CẤM TUYỆT ĐỐI** | **Không được import** `node:http`, `node:https`, `node:http2` trong `src/`. *(Chỉ được phép dùng `node:http` trong thư mục `tests/` để tạo mock upstream server hoặc client kiểm thử đối chiếu chuẩn.)* |
| **Phong cách Kiến trúc** | Ưu tiên **Data Structures + Focused Functions** và interface rõ ràng; tránh lạm dụng kế thừa OOP nhiều tầng phức tạp. |
| **Luật Bộ nhớ & Hiệu năng** | Cấm dùng `Buffer.concat()` trong vòng lặp đọc mạng (tránh $O(n^2)$). Cấm dùng mọi API đồng bộ (`*Sync`) trong luồng xử lý request/proxy. |
| **Luật Socket & Backpressure** | TCP Server bắt buộc bật `{ pauseOnConnect: true, noDelay: true }`. Mọi kết nối TCP đi ra (upstream) cũng phải bật `noDelay: true` và cấu hình tương thích `TCPConn` (tạm dừng trước khi đọc). |
| **Luật Quản lý Tài nguyên** | Mọi `net.Socket`, `FileHandle`, `Stream`, `Timer` đều phải được đóng/hủy an toàn trong khối `finally` hoặc `close()` có tính lũy đẳng (gọi đóng nhiều lần không lỗi), kể cả khi client hoặc upstream ngắt kết nối đột ngột. |
| **Luật Bảo mật Giao thức** | Giới hạn kích thước HTTP Header tối đa `8192` bytes (`413`). Từ chối ngay (`400`) nếu request chứa đồng thời `Content-Length` và `Transfer-Encoding` (chống *HTTP Request Smuggling*) hoặc chứa ký tự `CR`/`LF` lồng trong giá trị header. Chặn tuyệt đối *Path Traversal* ở static server. |

---

## 3. Cấu trúc Thư mục Chuẩn

```text
my-http-server/
├── AGENTS.md                   # File này: luật ràng buộc & quy trình điều phối AI Agent
├── SPEC.md                     # Kiến trúc lõi, hợp đồng kiểu dữ liệu & quy tắc giao thức
├── MILESTONES.md               # Các mốc bàn giao, gồm Mốc 6.1 trước reverse proxy
├── package.json
├── tsconfig.json
├── src/
│   ├── core/
│   │   ├── tcp.ts              # TCPConn, soInit, soConnect, soRead, soWrite, timeout helpers
│   │   ├── buffer.ts           # DynBuf, bufPush, bufPop (amortized O(1) với deferred compaction)
│   │   └── errors.ts           # HTTPError, UpstreamError và mã trạng thái chuẩn
│   ├── http/
│   │   ├── types.ts            # HTTPReq, HTTPRes, BodyReader, ServerConfig
│   │   ├── headers.ts          # fieldGet, fieldGetAll, fieldDelete, validateHeader, hop-by-hop helpers
│   │   ├── parser.ts           # cutHeaderBlock, parseHTTPReq, parseHTTPRes
│   │   ├── body.ts             # readerFromReq, readerFromRes, readerFromConnLength, readerFromChunked, readerFromEOF, readerFromMemory, readerFromGenerator
│   │   ├── writer.ts           # encodeHTTPReq, encodeHTTPResp, writeHTTPReq, writeHTTPResp
│   │   └── server.ts           # serveClient, newConn, graceful shutdown
│   ├── features/
│   │   ├── static.ts           # Static File Server, MIME types, chống Path Traversal, FileHandle lifecycle
│   │   ├── stream-bridge.ts    # bodyReaderToReadable, readableToBodyReader (bảo toàn backpressure)
│   │   └── compression.ts      # Thương lượng Accept-Encoding: gzip, httpRespCompress
│   ├── proxy/
│   │   ├── client.ts           # HTTP/1.1 Upstream Client (gửi request & đọc response qua TCPConn)
│   │   ├── reverse-proxy.ts    # Streaming forwarding 2 chiều, chuẩn hóa hop-by-hop & X-Forwarded-* headers
│   │   ├── pool.ts             # Upstream Keep-Alive Connection Pool (idle timeout, max connections)
│   │   ├── load-balancer.ts    # Round-Robin, Weighted Round-Robin, Least Connections
│   │   └── health-check.ts     # Active Health Check (định kỳ) & Passive Health Check (circuit breaking/failover)
│   ├── router.ts               # Định tuyến: /echo, /stream, /static/*, /api/* (proxy)
│   └── main.ts                 # Entry point khởi chạy server & đăng ký SIGINT/SIGTERM
├── public/                     # Tệp mẫu phục vụ kiểm thử Static File & Compression
└── tests/                      # Unit tests & Integration tests (node:test)
```

---

## 4. Quy trình Làm việc Bắt buộc của Codex (Execution Protocol)

Mỗi lần chỉ triển khai **đúng 1 Mốc** trong `MILESTONES.md`. Không nhảy cóc, không gộp nhiều mốc cùng lúc.

Mốc 6.1 dùng bộ đo độc lập dưới `tests/bench/`. Riêng harness và test vòng đời tiến trình được dùng `node:perf_hooks` để đo, `node:child_process` để khởi chạy và thu hồi tiến trình kiểm thử. Benchmark chạy theo yêu cầu với lệnh riêng. Phiên bản Node, thông số máy và số đo thực tế phải đi kèm báo cáo.

1. **Bước 1 — Đọc & Lập kế hoạch (Plan First):** Đọc `AGENTS.md`, `SPEC.md`, `MILESTONES.md` và mã nguồn hiện có. Liệt kê ngắn gọn các file sẽ tạo/sửa, chữ ký hàm chính, và các biên lỗi (*edge cases*) sẽ xử lý. **Dừng lại chờ người dùng duyệt trước khi viết code.**
2. **Bước 2 — Triển khai (Implement):** Viết mã nguồn tuân thủ đúng hợp đồng kiểu dữ liệu trong `SPEC.md` và các ràng buộc trong phần 2. Không sửa phá vỡ giao diện của các mốc trước.
3. **Bước 3 — Kiểm thử (Test & Verify):** Viết đầy đủ unit test và integration test bằng `node:test` bao phủ mọi mục trong phần *Definition of Done & Kịch bản Kiểm thử* của mốc hiện tại.
4. **Bước 4 — Quality Gate (Cổng Kiểm soát Chất lượng):** Chỉ báo hoàn thành khi tất cả tiêu chí sau cùng đạt:
   * `npx tsc --noEmit` đạt 0 lỗi.
   * Quét toàn bộ `src/` xác nhận không tồn tại `node:http`, `node:https`, `node:http2`, `Buffer.concat` trong vòng đọc, và không có lời gọi `*Sync(`.
   * Toàn bộ test suite (`node --test`) pass 100%, bao gồm **regression test** của tất cả các mốc trước đó.
   * Báo cáo ngắn gọn kết quả test, các quyết định thiết kế quan trọng và những điểm người dùng nên review kỹ.

---

## 5. Prompt Mẫu Giao việc cho Codex (Dùng cho từng Mốc)

Sao chép prompt dưới đây và thay `[Mốc X - Tên mốc]` tương ứng với tiến độ hiện tại:

```text
Đọc kỹ AGENTS.md, SPEC.md và MILESTONES.md.
Hiện tại chúng ta chỉ thực hiện duy nhất: [Mốc X - Tên mốc].

Quy trình bắt buộc:
1. Lập kế hoạch triển khai ngắn gọn (danh sách file tạo/sửa, các hàm chính, các edge cases và rủi ro tài nguyên cần chặn) rồi dừng lại chờ tôi duyệt trước khi viết code.
2. Sau khi tôi duyệt, cài đặt code TypeScript chế độ strict theo đúng SPEC.md và Hard Constraints trong AGENTS.md (cấm dùng node:http trong src/, cấm API Sync, đảm bảo backpressure và đóng tài nguyên trong finally).
3. Viết bộ test tự động bằng node:test phủ 100% mục "Definition of Done & Kịch bản Kiểm thử" của [Mốc X].
4. Chạy `npx tsc --noEmit` và toàn bộ test suite (bao gồm tất cả các mốc trước) đến khi pass 100%, sau đó tóm tắt ngắn gọn kết quả và những chỗ tôi cần review kỹ.
```
