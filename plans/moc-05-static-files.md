# Mốc 5 — Phục vụ file tĩnh và quản lý FileHandle

Chủ dự án duyệt ngày 07/12/2026, baseline `main@d411c3a`, cây làm việc sạch. Phạm vi theo [Mốc 5](../MILESTONES.md), [hợp đồng BodyReader và vòng đời response](../SPEC.md) và [ràng buộc dự án](../AGENTS.md).

## Mục tiêu và thiết kế

Phục vụ GET và HEAD dưới `/static/` từ `public/` bằng Node.js 20+, TypeScript strict, không thêm dependency. Router chuyển request tới handler bất đồng bộ. Writer tiếp tục chờ từng lần ghi socket và tạo Content-Length từ BodyReader. Server chịu trách nhiệm đóng response trong finally.

## Công việc và nghiệm thu

- [x] **M5.1 — Đường dẫn và metadata.** Tạo `src/features/static.ts` với `serveStatic(req: HTTPReq, root: string): Promise<HTTPRes>`. Bỏ query trước khi decode, trả 400 cho encoding hỏng hoặc NUL, kiểm tra đường dẫn thật bên trong root kể cả index, symlink và junction. File thiếu trả 404, thư mục thử index.html. Kiểm tra MIME cho chín đuôi trong Mốc 5 và mặc định application/octet-stream.
- [x] **M5.2 — Vòng đời handle.** Dùng `readerFromStaticFile(fp: FileHandle, size: number): BodyReader`, lấy size bằng stat trên handle vừa mở. Mỗi read lấy tối đa 64 KiB và số byte còn lại. HEAD đóng ngay khi có metadata. GET chuyển quyền đóng cho server. Kiểm tra lỗi stat, file rỗng, EOF sớm và close đồng thời.
- [x] **M5.3 — Ghép vào server.** Sửa `src/router.ts`, `src/http/server.ts` và caller trực tiếp trong `tests/http.test.ts`. Hỗ trợ cả handler đồng bộ và bất đồng bộ. Thêm `public/index.html`. Kiểm tra route mặc định qua TCP, HEAD không có byte body.
- [x] **M5.4 — Kiểm thử.** Thêm `tests/static.test.ts` vào `package.json`. So SHA-256, MIME và độ dài cho HTML, JSON, nhị phân lớn. Kiểm tra ít nhất 5 biến thể đường dẫn bị chặn. Hủy 200 kết nối sau 8 KiB body, đo số lần mở và đóng handle thật và yêu cầu số còn mở bằng 0.

## Điểm review

Kiểm tra ranh giới theo thành phần đường dẫn, kể cả đường dẫn Windows. Kiểm tra lại index khi đi qua liên kết. Dùng thư mục nội dung do người vận hành quản lý. Chỉ bàn giao handle sau khi tạo response thành công. File tăng hoặc giảm trong khi đọc phải giữ đúng framing hoặc đóng kết nối.

## Cổng kiểm chứng

Tại thư mục gốc chạy `npx tsc --noEmit`, `node --test`, `npm test`, `git diff --check` và quét `src/` tìm module HTTP bị cấm, Buffer.concat trong vòng đọc và API đồng bộ. Hoàn tác bằng cách đảo các thay đổi Mốc 5, không cần di trú dữ liệu.

## Kết quả nghiệm thu — VERIFIED

Chạy tại `D:\web-server` trên Windows, Node.js v24.15.0, ngày 07/12/2026.

| Lệnh | Exit | Kết quả |
|---|---:|---|
| `npx tsc --noEmit` | 0 | TypeScript strict đạt. |
| `node --test` và `npm test` | 0 mỗi lệnh | 45/45 mỗi lượt, gồm 39 hồi quy và 6 test mới, 0 bỏ qua. |
| `rg -n 'node:https?2?\|Buffer\.concat\s*\(\|\b\w+Sync\s*\(' src` | 1 | Không có kết quả khớp. |
| `git diff --check` | 0 | Đạt kiểm tra whitespace. |

- **M5.1 và M5.3.** GET trả đúng MIME, Content-Length và SHA-256 cho 10 fixture, gồm file nhị phân 3 MiB + 17 byte. HEAD trên route mặc định trả đúng header và 0 byte body trước GET kế tiếp trên cùng socket. Đường dẫn vượt root, junction ra ngoài, NUL và encoding hỏng đều bị từ chối.
- **M5.2 và M5.4.** Reader giới hạn 64 KiB/lần, dừng đúng kích thước đã công bố, phát hiện file bị cắt ngắn. HEAD và lỗi fstat đều đóng handle. Sau 200 lượt reset ở 8192 byte body đầu của file 32 MiB, bộ đếm ghi nhận 200 lần mở, 200 lần đóng, 0 còn mở.
- **Quyết định.** Method khác GET/HEAD trên route tĩnh trả 405 kèm Allow. Kiểm tra trên Windows với public/ do người vận hành quản lý. Quyền ghi đồng thời của tác nhân không tin cậy vào cây thư mục nằm ngoài mô hình đã kiểm chứng.
