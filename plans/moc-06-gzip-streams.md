# Mốc 6 — Kế hoạch nén HTTP bằng gzip và tích hợp Node.js Stream API

**Phê duyệt** — Chủ dự án duyệt trực tiếp ngày 09/12/2026 và yêu cầu dùng Ponytail để coding. Baseline `main@ea626e1`, cây làm việc sạch trước khi lập kế hoạch.

**Mục tiêu** — Client HTTP/1.1 tải được file văn bản qua gzip, giải nén đúng từng byte. Client chậm tạo backpressure đến tận nguồn. Client hủy tải giải phóng cả chuỗi tài nguyên.

**Căn cứ** — [Mốc 6 và bốn kịch bản nghiệm thu](../MILESTONES.md), [hợp đồng BodyReader, HTTPRes và vòng đời tại §2.2, §3.3](../SPEC.md), [hard constraints và quality gate](../AGENTS.md).

## Phạm vi và điểm tích hợp

| File dự kiến | Thay đổi sau khi duyệt |
|---|---|
| `src/features/stream-bridge.ts` (mới) | Hai adapter giữa `BodyReader` và byte stream của Node. |
| `src/features/compression.ts` (mới) | Thương lượng gzip, chọn MIME, hợp nhất header và quản lý pipeline. |
| `src/http/server.ts` | Trong `serveClient`, áp dụng filter sau `await handler(...)` và trước writer, trong phạm vi `try/finally` sở hữu response. Truyền tín hiệu ngắt socket hiện có. |
| `tests/stream-bridge.test.ts`, `tests/compression.test.ts` (mới) | Unit test adapter, negotiation, lỗi và cleanup của pipeline bằng `node:test`. |
| `tests/static.test.ts` | Integration qua socket thật. Tái dùng fixture, server cổng động và bộ đếm `trackOpens`. Mở rộng helper GET để truyền header. |
| `package.json` | Đăng ký hai suite mới vào script test đang liệt kê file tường minh. |

Tái dùng `fieldGet`, `fieldGetAll`, `fieldDelete`, reader file đọc tối đa 64 KiB/lần và writer đang chờ từng `soWrite`. Các route hiện không khai báo MIME sẽ đi qua bộ lọc ở dạng thô. Công việc giới hạn ở origin server của Mốc 6.

Áp dụng Node.js 20+, TypeScript `strict` và `noUncheckedIndexedAccess`, 0 runtime dependency. Phần runtime mới chỉ cần `node:stream`, `node:zlib` và module nội bộ. Duy trì giới hạn header 8192 byte, backpressure của TCP và drain request khi keep-alive. Bộ nhớ phụ trợ bị giới hạn theo kích thước chunk và high-water mark.

## Trình tự triển khai

- [x] **M6.1 — Adapter đọc theo nhu cầu.** Viết test trước trong `tests/stream-bridge.test.ts`, sau đó tạo `bodyReaderToReadable(reader: BodyReader): Readable` và `readableToBodyReader(stream: Readable, length = -1): BodyReader`. Adapter xuôi chỉ gọi một `reader.read()` tại một thời điểm từ `_read`, push chunk hoặc `null` tại EOF. `_destroy` đợi `reader.close?.()` và chuyển lỗi về callback. Adapter ngược dùng một async iterator, trả byte theo từng lần đọc, trả Buffer rỗng khi hết, giữ giá trị length được truyền. `close()` hủy stream, đợi teardown và dùng chung một promise khi gọi nhiều lần. Kiểm tra binary round-trip, length biết trước và mặc định, EOF lặp lại, consumer tạm dừng, read lỗi, close trước lần đọc đầu và close khi read đang chờ. Đo số lần read đồng thời và lượng đọc trước bằng nguồn đếm chunk lớn hơn high-water mark.
- [x] **M6.2 — Thương lượng và header.** Trong `compression.ts`, dùng helper nội bộ `acceptsGzip(headers: Buffer[]): boolean`. Đọc mọi dòng Accept-Encoding, tách token bằng dấu phẩy, xử lý OWS, hoa/thường và qvalue từ 0 đến 1 với tối đa ba chữ số thập phân. Thiếu header, giá trị rỗng hoặc chỉ có coding khác trả identity. Đề xuất cho trường hợp đặc tả để mở: wildcard dương cho phép gzip khi thiếu token gzip cụ thể, token gzip có q bằng 0 luôn chặn kể cả khi lặp hoặc đi kèm wildcard. Token gzip có q sai cú pháp không cấp quyền nén. Test bảng bao gồm các biên này và `xgzip`.
- [x] **M6.3 — Tạo và đóng response nén.** Cung cấp `httpRespCompress(req: HTTPReq, res: HTTPRes, signal?: AbortSignal): HTTPRes`. Chỉ nén khi method khác HEAD, status 200, thiếu Content-Encoding, client chấp nhận gzip và MIME sau khi bỏ tham số thuộc `text/*`, `application/json`, `application/javascript`, `image/svg+xml`. Giữ code, reason và các header khác. Với biến thể nén, đặt `Content-Encoding: gzip`, xóa mọi Content-Length cũ, đặt body length −1. Đề xuất thêm `Vary: Accept-Encoding` cho cả GET đủ điều kiện nhưng trả identity và HEAD tương ứng để cache phân biệt biến thể. Giữ các token Vary có sẵn, chống trùng theo tên không phân biệt hoa/thường, giữ nguyên `Vary: *`. Test đủ bốn nhóm MIME, MIME có charset, HEAD, status khác 200, Content-Encoding đã có, thiếu MIME, file rỗng và Vary nhiều dòng.
- [x] **M6.4 — Backpressure, lỗi và quyền đóng.** Trong filter, nối adapter nguồn → `createGzip()` bằng `pipeline` từ `node:stream`, bọc đầu ra bằng adapter ngược. Writer kéo đầu ra ngay sau khi nhận response. Gắn AbortSignal của kết nối vào pipeline qua `addAbortSignal` trên stream. Outer close phải chủ động hủy khi đọc dở và đợi cả pipeline lẫn teardown của nguồn, kể cả trước byte gzip đầu tiên. Phân biệt hủy chủ động với lỗi đọc/nén thật. Quan sát lỗi ngay từ lúc nối stream để tránh rejection hoặc sự kiện error không có listener. Trong server, giữ body gốc thuộc quyền đóng của `finally` cho đến khi nhận thành công body thay thế. Test nguồn lỗi trước/sau khi ghi header, ngắt lúc chờ nguồn, destroy đầu ra và close song song. Xác nhận lỗi tới consumer, nguồn chỉ đóng một lần, lỗi giữa response kết thúc socket và không ghi response thứ hai. Giữ hành vi TCP half-close của server.
- [x] **M6.5 — Kiểm thử end-to-end.** Bổ sung bốn kịch bản trong bảng dưới vào `tests/static.test.ts`. Kiểm tra thêm HEAD rồi GET trên cùng socket, cập nhật header Vary mong đợi trong assertion byte-for-byte hiện có và tiếp tục xác nhận HEAD có 0 byte body. Dùng ít nhất một request gzip qua router mặc định tới `/static/index.html`. Chạy từng suite mới ở bước đỏ/xanh bằng `node --import tsx --test <file>`, sau đó chạy toàn bộ cổng kiểm chứng.

## Definition of Done và bằng chứng cần thu

| AC | Kịch bản tự động | Điều kiện đạt |
|---|---|---|
| M6-AC1 · gzip | Tạo `large.txt` tổng hợp 4 MiB với văn bản lặp. Gửi GET với gzip. Client `node:http` bỏ HTTP chunk framing, đếm byte payload nén và giải nén bằng `createGunzip()`. Tính SHA-256 của fixture và dữ liệu khôi phục bằng Web Crypto như test static hiện có. | Status 200, hash và số byte sau giải nén khớp nguồn. Header có gzip, chunked, Vary chứa Accept-Encoding, vắng Content-Length. Ngưỡng đề xuất cho fixture lặp: payload nén < 50% gốc. Ghi số byte, tỉ lệ và hash. |
| M6-AC2 · identity | GET cùng file khi thiếu Accept-Encoding, khi chỉ có br và khi gửi gzip với q bằng 0. | Byte thô khớp fixture, đúng Content-Length, vắng Content-Encoding và Transfer-Encoding. |
| M6-AC3 · file đã nén | GET fixture với đuôi .png, .jpg, .zip, .gz và header chấp nhận gzip. Hai đuôi cuối hiện dùng MIME mặc định application/octet-stream. | Byte và Content-Length giữ đúng, vắng Content-Encoding. |
| M6-AC4 · hủy tải | Tạo file .txt 128 MiB theo block cố định có dữ liệu khó nén, ngoài cửa sổ đo. Sau warm-up, tải chậm và reset socket sau 8 KiB payload gzip, khi response còn dở. Lặp 20 lần, lấy mẫu RSS định kỳ, đếm byte nguồn đã đọc và theo dõi mở/đóng FileHandle thật sau khi tạo fixture. | Có đọc nhưng chưa cạn nguồn tại thời điểm reset, số lần mở = đóng = 20, live = 0 trong 5 giây sau lượt cuối. Đề xuất dùng ngưỡng hồi quy hiện có `peakRSS − baselineRSS < 64 MiB`. Ghi peak, delta, số byte nguồn và FD. Thu hồi socket, interval và fixture qua teardown kể cả khi assertion lỗi. |

Kiểm tra thủ công tùy chọn cho AC1: chạy server có fixture `public/large.txt`, dùng `curl.exe -sS -D headers.txt -H "Accept-Encoding: gzip" -o payload.gz http://127.0.0.1:1234/static/large.txt`. Đối chiếu header riêng, giải nén payload rồi so SHA-256 với nguồn. Tách header vì ví dụ `curl -i` trong milestone sẽ đưa cả HTTP header vào gunzip.

## Cổng kiểm chứng sau khi duyệt

Từ `D:\web-server`, ghi exit code, số test chạy và số test bỏ qua cho từng lệnh.

1. `npx tsc --noEmit` phải exit 0.
2. `npm test` phải chạy đầy đủ Mốc 1–6 và exit 0. Chạy thêm `node --test` khi runtime hỗ trợ TypeScript trực tiếp như môi trường nghiệm thu Mốc 5, đối chiếu số test thực thi. Với Node 20 dùng runner `node --import tsx --test` cùng danh sách file tường minh của npm.
3. `rg -n 'node:(http2|https|http)\b|\b\w+Sync\s*\(|Buffer\.concat\s*\(' src`. Exit 1 là không khớp. Nếu có Buffer.concat, kiểm tra vị trí gọi và xác nhận nằm ngoài vòng đọc mạng. Import bị cấm và lời gọi Sync phải có 0 kết quả.
4. `git diff --check` phải exit 0. Báo AC1–AC4 với số đo thực tế, regression, sai lệch và kiểm tra thủ công nếu đã chạy.

Hoàn tác bằng cách gỡ filter ở `serveClient` và đảo các thay đổi riêng của Mốc 6. Mốc này không có migration hoặc bước triển khai production.

## Kết quả nghiệm thu — VERIFIED

Ngày 09/12/2026, Windows, Node.js v24.15.0, thư mục `D:\web-server`. Đã triển khai M6.1–M6.5 trong các file nêu ở bảng phạm vi.

| Lệnh | Exit | Bằng chứng |
|---|---:|---|
| `npx tsc --noEmit` | 0 | TypeScript strict đạt. |
| `node --test` và `npm test` | 0 mỗi lệnh | 59/59 mỗi lượt, gồm 45 test hồi quy và 14 test mới, 0 bỏ qua. |
| Lệnh `rg` ở cổng kiểm chứng 3 | 1 | 0 kết quả khớp trong src/. |
| `git diff --check` | 0 | Đạt kiểm tra whitespace. |

- **AC1.** Trên HTTP/1.1, file 4.194.304 byte truyền 10.221 byte gzip (0,24% kích thước gốc). Nhận đủ Content-Encoding, Transfer-Encoding và Vary theo kế hoạch. Client giải nén đúng độ dài và SHA-256 `3cf997b844eb0efae005896956ddfa25fe2f9207c4d7953b70e10dc716c7f93e`.
- **AC2–AC3.** GET thiếu Accept-Encoding, chỉ nhận br hoặc gửi gzip;q=0 đều nhận đúng byte gốc và Content-Length. Kết quả tương tự cho .png, .jpg, .zip và .gz khi yêu cầu gzip.
- **AC4.** Trong lượt `node --test`, hủy 20 kết nối sau 8.192 byte gzip của file 128 MiB. Mở 20 handle, đóng đủ 20. Lượng đọc tối đa 327.680 byte/nguồn, RSS đỉnh 127.238.144 byte, tăng 5.210.112 byte so với baseline đã warm-up. Số đo áp dụng cho fixture và môi trường này.
- **Quyết định triển khai.** Nếu client gán q cho identity cao hơn gzip, server ưu tiên identity. Chỉ SP và HTAB được coi là OWS. Test kiểm tra trực tiếp cả hai quyết định.
- **Vòng đời.** Đã tái hiện và sửa các trường hợp tắt sự kiện close, hủy khi read đang chờ và lỗi đóng nguồn trong lúc hủy gzip. Kiểm chứng qua unit test và HTTP thật. Bước curl thủ công là tùy chọn, bằng chứng AC1 lấy từ client HTTP tự động.
