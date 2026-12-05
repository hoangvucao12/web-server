# Mốc 3 — HTTP/1.1 Server cơ bản, Keep-Alive và Streaming Body

**Chủ dự án đã duyệt Mốc 3 và cả hai đề xuất ngày 03/12/2026. Đã kiểm chứng.** Baseline `43d8b2a`, working tree sạch trước khi tạo kế hoạch.

Phạm vi theo [AGENTS.md](../AGENTS.md), [SPEC.md, mục 2.1–2.2 và 3.1–3.3](../SPEC.md) và [MILESTONES.md, Mốc 3](../MILESTONES.md). Giữ nguyên API và test Mốc 1–2, TypeScript strict, `noUncheckedIndexedAccess` và dependencies.

## 1. Hai quyết định đã duyệt

- [x] Trả `501 Not Implemented` và đóng kết nối khi request dùng `chunked` hợp lệ. Các trường hợp sai giao thức vẫn trả `400`. Đọc và ghi chunked thuộc Mốc 4.
- [x] Cho phép `node:crypto` riêng trong `tests/http.test.ts` để tính SHA-256 theo luồng. Đây là ngoại lệ đối với danh sách module trong AGENTS.

## 2. File và hàm chính

Tạo các file sau, chỉ sửa `package.json` để thêm script khởi chạy và đưa test Mốc 3 vào `npm test`.

| File mới | Hợp đồng và hành vi |
|---|---|
| `src/core/errors.ts` | `HTTPError(code, message)` và reason phrase cho `200, 400, 403, 404, 413, 500, 501, 502, 503, 504`. |
| `src/http/types.ts` | `HTTPReq`, `HTTPRes`, `BodyReader` theo SPEC. Giữ URI và header ở dạng byte thô. |
| `src/http/headers.ts` | `fieldGet`, `fieldGetAll`, `fieldDelete` so khớp tên không phân biệt hoa/thường. Bỏ SP và TAB ở hai đầu giá trị. `validateHeader` kiểm tra tên và giá trị. |
| `src/http/parser.ts` | `cutHeaderBlock(buf: DynBuf): Buffer \| null` tách đến hết `\r\n\r\n`. `parseHTTPReq(data: Buffer): HTTPReq` kiểm tra dòng request và từng header. |
| `src/http/body.ts` | `readerFromReq(conn, buf, req)`, `readerFromConnLength(conn, buf, len)` và `readerFromMemory(data)` trả `BodyReader`. |
| `src/http/writer.ts` | `encodeHTTPResp(res): Buffer` gom dòng trạng thái và header thành một buffer. `writeHTTPResp(conn, res, method): Promise<void>` ghi đúng `Content-Length`, bỏ body với `HEAD`. |
| `src/http/server.ts`, `src/router.ts` | `serveClient(conn: TCPConn): Promise<void>` xử lý tuần tự. `route(req, body): HTTPRes` trả trực tiếp reader cho `/echo`, mặc định trả `hello world.\n`. |
| `src/main.ts` | Lắng nghe tại `127.0.0.1:1234` bằng `node:net` với `pauseOnConnect: true` và `noDelay: true`. |
| `tests/http.test.ts` | Unit test và integration test trên TCP loopback bằng `node:test` và `node:assert/strict`. |

## 3. Biên lỗi và vòng đời tài nguyên

- [x] Giới hạn từng khối header ở 8192 byte, kể cả dấu kết thúc. Vượt giới hạn trả `413`. Không tính body hoặc request tiếp theo vào giới hạn.
- [x] Trả `400` rồi đóng nếu tên trường sai, giá trị có CR/LF lồng, có cả `Content-Length` và `Transfer-Encoding`, hoặc GET/HEAD có body. Chỉ nhận độ dài gồm chữ số thập phân, không vượt `Number.MAX_SAFE_INTEGER` và nhất quán giữa các trường lặp.
- [x] Xử lý byte sẵn trong `DynBuf` trước `soRead`, chỉ lấy đủ độ dài body. Bảo vệ dữ liệu đang dùng khi `bufPop` dồn bộ đệm. Chờ từng `soWrite` trước khi đọc khối tiếp theo để giữ RAM O(1).
- [x] Sau phản hồi, xả hết body chưa đọc trước khi nhận request kế tiếp. Đóng sau HTTP/1.0 hoặc `Connection: close`. EOF giữa hai request là kết thúc bình thường. EOF giữa request trả `400` nếu chưa gửi phản hồi và socket còn ghi được.
- [x] Nếu đã bắt đầu gửi phản hồi mà xảy ra lỗi, đóng kết nối để tránh gửi thêm dòng trạng thái. Gọi `res.body.close?.()` trong `finally` của từng request và hủy socket trong `finally` của kết nối, kể cả khi client ngắt sớm.

## 4. Nghiệm thu

- [x] Kiểm tra tự động và đối chiếu bằng `curl.exe -i http://127.0.0.1:1234/`. Kỳ vọng `HTTP/1.1 200 OK`, `Content-Length: 13` và `hello world.\n`.
- [x] Sinh 100 MiB theo từng khối cho `POST /echo`, gửi và nhận đồng thời. Đối chiếu số byte và SHA-256 hai chiều, ghi RSS ban đầu và đỉnh, kiểm tra mức tăng. Thử client đọc chậm và ngắt giữa chừng.
- [x] Gửi `POST /` có 10 KiB body bị handler bỏ qua rồi `GET /` trên cùng socket. Kiểm tra hai phản hồi `200` đúng thứ tự, kể cả khi cuối body và đầu request sau nằm trong cùng khối TCP.
- [x] Kiểm tra header phân mảnh, đúng 8192 byte và 8193 byte, các trường hợp `400`, `HEAD`, EOF, đóng kết nối và giải phóng reader khi lỗi.
- [x] Tại gốc dự án, chạy `npx tsc --noEmit`, `npm test`, `node --test` và `git diff --check`. Yêu cầu toàn bộ test Mốc 1–3 pass, không skip. Quét `src/` tìm `node:http`, `node:https`, `node:http2`, `*Sync(` và `Buffer.concat` trong vòng đọc mạng.

## 5. Kết quả kiểm chứng ngày 03/12/2026

**VERIFIED** tại `D:\web-server` trên Node.js `v24.15.0`. Các lệnh nghiệm thu ở mục 4 đều trả mã 0. Cả hai lượt chạy test đạt 31/31, gồm 19 test hồi quy và 12 test Mốc 3, không bỏ qua test nào. Quét mã nguồn bằng `Select-String` không tìm thấy mẫu bị cấm.

- `curl.exe` nhận `200 OK`, `Content-Length: 13` và `hello world.\n`. Test xả 10 KiB nhận đủ hai phản hồi. Các trường hợp sai giao thức, vượt giới hạn và chunked trả đúng `400`, `413` và `501`.
- Echo 104.857.600 byte khớp SHA-256 `8baacd3e10b76eb14e64110f8a23b19210d0dd317839342f30cda72c5b59c218`. Trong lượt `npm test`, RSS của tiến trình chạy cả client và server tăng từ 79.560.704 lên đỉnh lấy mẫu 97.890.304 byte, dưới ngưỡng tăng 64 MiB của test.
- Server bật `allowHalfOpen` để còn ghi được lỗi khi client kết thúc chiều gửi. Reader phản hồi đóng trước khi chờ xả phần upload còn lại. Header do handler tạo sai trả `500` nếu chưa ghi byte nào.
- Chưa kiểm chứng trên Node.js 20. Mốc 3 chưa đặt thời hạn chờ client gửi tiếp dữ liệu.
