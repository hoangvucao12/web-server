# Mốc 4 — Nội dung động và Chunked Transfer Encoding

Chủ dự án duyệt kế hoạch ngày 05/12/2026. Baseline `main` tại `025755f`, cây làm việc sạch. Chỉ triển khai [Mốc 4](../MILESTONES.md) theo [AGENTS.md](../AGENTS.md) và [SPEC.md, mục 2.2 và 3.1–3.3](../SPEC.md).

## Phạm vi

Thay phản hồi `501` của Mốc 3 bằng đọc và ghi chunked HTTP/1.1 theo luồng. Giữ nguyên hợp đồng `BodyReader`, TCP, TypeScript strict và `noUncheckedIndexedAccess`. Không thêm dependency, thay đổi schema, commit hay deploy. Có thể hoàn tác riêng các thay đổi Mốc 4 mà không cần di trú dữ liệu.

## Các bước và tiêu chí kiểm chứng

- [x] **M4.1 — Đọc request** ở `src/http/body.ts`. Cho `readerFromReq` chọn `readerFromChunked(conn: TCPConn, buf: DynBuf): BodyReader` khi coding cuối là `chunked`. Đọc hex và bỏ qua extension, đọc payload từng mảnh, kiểm tra CRLF, tiêu thụ trailer đến dòng trống. Giới hạn riêng dòng kích thước và tổng trailer ở 8192 byte kể cả CRLF. Báo lỗi khi hex không hợp lệ, tràn số, sai CRLF hoặc EOF sớm. Không lấy byte của request kế tiếp.
- [x] **M4.2 — Ghi response** ở `src/http/writer.ts`. Trong `encodeHTTPResp` và `writeHTTPResp`, nếu độ dài âm, dùng `Transfer-Encoding: chunked` cho HTTP/1.1, bỏ `Content-Length`, ghi `<hex>\r\n<data>\r\n` và kết thúc bằng `0\r\n\r\n`. Chờ từng `soWrite` để giữ RAM O(1). HEAD không ghi body. HTTP/1.0 kết thúc luồng bằng đóng kết nối.
- [x] **M4.3 — Sinh và hủy luồng** ở `src/http/body.ts`, `src/router.ts` và `src/http/server.ts`. Thêm `readerFromGenerator(gen: AsyncGenerator<Buffer>): BodyReader`, độ dài `-1`, đóng lặp an toàn qua `gen.return(undefined)`. Route `/stream` phát 5 dòng cách nhau 1 giây. Khi socket lỗi hoặc đóng, ngắt thời gian chờ, dọn timer và listener trong `finally`. Giữ cơ chế xả body và đóng reader của Mốc 3.
- [x] **M4.4 — Nghiệm thu** trong `tests/http.test.ts`. Thay test `501` bằng request hợp lệ, giữ các ca chống smuggling. Kiểm tra byte trên TCP, SHA-256 của 100 MiB với dòng hex bị chia đôi, backpressure và RSS, hai phản hồi `200` sau echo hoặc xả body, trailer, EOF, phát từng dòng và hủy trong lúc generator đang chờ.

## Điểm cần review

Không gom cả chunk vào RAM. Không ghi thêm status hoặc chunk kết thúc sau lỗi giữa luồng. Phân biệt socket bị hủy với client chỉ đóng chiều gửi. Không để `gen.return()` chờ hết timer khi socket bị hủy.

## Kiểm tra từ thư mục gốc

Chạy `npx tsc --noEmit`, `node --test`, `npm test`, `git diff --check` và quét toàn bộ `src/` tìm module HTTP bị cấm, `Buffer.concat` và API đồng bộ. Đối chiếu `curl.exe -N -i http://127.0.0.1:1234/stream` với thời điểm từng dòng đến.

## Kết quả nghiệm thu — VERIFIED

Đã chạy tại `D:\web-server` trên Node.js v24.15.0 ngày 05/12/2026.

| Lệnh | Exit | Kết quả |
|---|---:|---|
| `npx tsc --noEmit` | 0 | Không có lỗi kiểu. |
| `node --test`, `npm test` | 0 mỗi lệnh | Mỗi lượt đạt 39/39, không bỏ qua test. |
| `curl.exe -N -i http://127.0.0.1:1234/stream` | 0 | HTTP 200, chunked. Năm dòng đến ở 47, 1051, 2066, 3068 và 4069 ms. |
| `curl.exe -i -H "Transfer-Encoding: chunked" --data-binary "chunked-echo" http://127.0.0.1:1234/echo` | 0 | HTTP 200, chunked, nhận đúng nội dung. |
| `git diff --check` | 0 | Không có lỗi whitespace. |
| Quét `src/` bằng `rg` | 1 | Không có kết quả khớp mẫu cấm. |

- **M4.1–M4.2** — Một chunk 100 MiB có dòng hex bị chia đôi. SHA-256 hai chiều cùng bằng `8baacd3e10b76eb14e64110f8a23b19210d0dd317839342f30cda72c5b59c218`. RSS tăng 15.724.544 byte trong lượt `node --test`. Client ngừng đọc làm chậm upload. Echo và xả body đều giữ đúng hai phản hồi 200 trên cùng socket.
- **M4.3–M4.4** — Khi client reset sau dòng đầu, generator dọn tài nguyên trong 0,7 ms ở lượt đo. FIN riêng chiều gửi vẫn cho phép nhận đủ 5 dòng. Thời gian và RSS phụ thuộc môi trường.
- **Quyết định triển khai** — Đọc mảnh đầu trước khi gửi status cho luồng chưa biết độ dài. Lỗi ở dòng kích thước đầu của echo trả 400. Lỗi sau khi đã gửi status làm đóng socket. Trailer vượt 8192 byte trả 413 khi còn có thể gửi lỗi. Không giải mã các coding đứng trước chunked.
