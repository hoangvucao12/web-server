# Mốc 2 — Bộ đệm động và phân tách thông điệp trên luồng byte

**Chủ dự án đã duyệt. Mốc 2 đã được kiểm chứng.** Baseline trên nhánh `main` tại `64fae88`, working tree sạch.
Phạm vi theo [AGENTS.md](../AGENTS.md), [SPEC.md §2.1](../SPEC.md) và [MILESTONES.md, Mốc 2](../MILESTONES.md). Giữ nguyên API TCP, cấu hình TypeScript strict và dependencies.

## 1. Bộ đệm và cắt dòng

- [x] Tạo `src/core/buffer.ts` và `tests/buffer.test.ts`. Giữ đúng ba trường `data: Buffer`, `offset: number`, `length: number` của `DynBuf`.

| Chữ ký | Hành vi |
|---|---|
| `bufPush(buf: DynBuf, data: Buffer): void` | Khi thiếu chỗ ở đuôi, tăng gấp đôi dung lượng theo lũy thừa của 2, tối thiểu 32 byte. Chỉ chép vùng còn hiệu lực sang bộ đệm mới. |
| `bufPop(buf: DynBuf, len: number): void` | Từ chối độ dài không nguyên hoặc ngoài khoảng hợp lệ trước khi đổi trạng thái. Khi rỗng, đặt offset về 0. Nếu còn dữ liệu, chỉ dùng `copyWithin` khi offset đạt ít nhất nửa dung lượng. |
| `bufView(buf: DynBuf): Buffer` | Trả `subarray` của vùng còn hiệu lực, dùng trước lần thay đổi bộ đệm tiếp theo. |
| `cutMessage(buf: DynBuf, scanFrom?: number): Buffer \| null` | Tìm LF từ vị trí tương đối, mặc định 0. Nếu thiếu LF, giữ nguyên dữ liệu. Nếu đủ dòng, sao chép cả LF bằng `Buffer.from` trước khi pop. |

- [x] Kiểm tra 50.000 lượt push/pop xen kẽ với dữ liệu còn tồn, đối chiếu từng byte, ghi thời gian và chặn tăng trưởng bất thường của tổng số byte phải dời. Kiểm tra sát ngưỡng nửa dung lượng, tăng dung lượng khi offset khác 0, dữ liệu rỗng, pop sai và bản sao không bị ghi đè.

## 2. Giao thức TCP thử nghiệm

- [x] Bổ sung `serveLines(conn: TCPConn): Promise<void>` trong `tests/tcp.test.ts`, tái dùng server loopback Mốc 1. Cắt hết dòng có sẵn trước `await soRead`. Khi thiếu LF, nhớ số byte đã quét. Sau mỗi dòng, quét lại từ 0.
- [x] Giữ nguyên byte thô, chờ từng `soWrite`. Trả `Echo: <msg>\n` hoặc `Bye.\n` khi gặp đúng `quit\n`, rồi dừng. Bỏ dòng dở khi EOF, thu nhận lỗi và hủy socket trong `finally`.
- [x] Đề xuất giới hạn **64 KiB mỗi dòng, kể cả LF**, riêng cho server thử nghiệm. Đóng kết nối khi dòng vượt giới hạn hoặc không còn chỗ cho LF. Không áp giới hạn lên cả lô dòng hay bộ đệm dùng chung.
- [x] Gửi `hello\n` từng byte cách nhau vài ms. Gửi `msg1\nmsg2\nquit\n` một lần, giữ client mở và kiểm tra đúng `Echo: msg1\nEcho: msg2\nBye.\n` rồi EOF. Kiểm tra dòng rỗng, byte ngoài UTF-8, EOF giữa dòng, giới hạn và dữ liệu sau `quit`.

## 3. Nghiệm thu

- [x] Sửa script `test` trong `package.json` để chạy cả hai file test với `tsx` trên Node 20+.
- [x] Tại gốc dự án, chạy `npx tsc --noEmit`, `npm test`, `node --test` và `git diff --check`. Đối chiếu số test Mốc 1–2, yêu cầu tất cả pass, không skip.
- [x] Quét toàn bộ `src/` tìm `node:http`, `node:https`, `node:http2`, `*Sync(` và `Buffer.concat` trong vòng đọc. Báo kết quả và thời gian stress test.
