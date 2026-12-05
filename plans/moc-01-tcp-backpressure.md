# Mốc 1 — Lớp lõi TCP bất đồng bộ và cơ chế backpressure

**Chủ dự án đã duyệt Mốc 1. Đã kiểm chứng.** Mục tiêu là đọc và ghi tuần tự trên từng kết nối, để client đọc chậm không làm hàng đợi ghi tăng vô hạn hoặc chặn client khác.

Khi lập kế hoạch, dự án chỉ có [AGENTS.md](../AGENTS.md), [SPEC.md](../SPEC.md) và [MILESTONES.md](../MILESTONES.md), chưa có mã nguồn, test hay Git repository. Giữ nguyên ba tài liệu và chỉ triển khai Mốc 1.

## File trong phạm vi

| File | Phạm vi |
|---|---|
| `package.json`, `package-lock.json`, `tsconfig.json` | Node.js LTS v20+, TypeScript bật `strict` và `noUncheckedIndexedAccess`. Không thêm dependency runtime. |
| `src/core/tcp.ts` | Giữ nguyên kiểu `TCPConn` theo SPEC §2.1, gồm `socket`, `err`, `ended` và `reader`. |
| `tests/tcp.test.ts` | Unit test và integration test bằng `node:test`, `node:assert/strict`. Chạy TCP Echo Server trên loopback với cổng do hệ điều hành cấp. |

## API và vòng đời kết nối

```ts
soInit(socket: net.Socket): TCPConn
soRead(conn: TCPConn): Promise<Buffer>
soWrite(conn: TCPConn, data: Buffer): Promise<void>
```

1. Tạo server với `{ pauseOnConnect: true, noDelay: true }`. Trong `soInit`, giữ socket ở trạng thái tạm dừng và ghi nhận các sự kiện `end`, `error`, `close` ngay cả khi chưa có lệnh đọc.
2. Trong `soRead`, dùng assertion để chặn hai lần đọc đồng thời. Đăng ký `reader` trước khi gọi `resume()`. Khi nhận `data`, gọi `pause()` ngay, xóa `reader` rồi mới trả dữ liệu. Nếu đã có lỗi thì reject ngay. EOF sạch trả `Buffer.alloc(0)`.
3. Trong `soWrite`, chờ callback ghi thành công và chờ thêm `drain` nếu `write()` trả `false`. Không phụ thuộc thứ tự hai tín hiệu. Khi có lỗi hoặc đóng đột ngột, reject thao tác đang chờ và gỡ listener tạm.
4. Vòng echo chờ ghi xong từng khối rồi mới đọc tiếp. Bắt lỗi riêng cho từng kết nối và gọi `socket.destroy()` trong `finally`. Dọn socket, server và timer của test kể cả khi assertion thất bại.

## Kiểm thử và nghiệm thu

- [x] Mở 5 client song song, đối chiếu từng byte echo và xác nhận client chậm không chặn các client còn lại.
- [x] Kiểm tra EOF và lỗi trước hoặc trong lúc đọc, hai lần đọc đồng thời, ngắt mạng khi đang ghi. Không để Promise treo, unhandled rejection hay socket còn mở.
- [x] Tạm dừng đọc ở client, ghi tuần tự các khối có kích thước cố định đến khi `soWrite` bị chặn. Kiểm tra `writableLength`, theo dõi RSS, sau đó cho client đọc tiếp và đối chiếu toàn bộ dữ liệu.
- [x] Từ thư mục gốc, chạy `npx tsc --noEmit` và toàn bộ `node --test`. Yêu cầu 0 lỗi kiểu, tất cả test đạt và không bỏ qua test.
- [x] Quét `src/` để loại trừ `node:http`, `node:https`, `node:http2`, lời gọi `*Sync()` và `Buffer.concat()` trong vòng đọc mạng.
