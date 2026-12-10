# Mốc 6.1 — Baseline origin HTTP/1.1 trên Windows

## Kết quả

- **Idle.** Cả ba lượt giữ đủ 10000 kết nối sau GET mồi qua cửa sổ 30 giây. Peak RSS lấy mẫu của origin tại mức này là 161–172 MiB. Một mẫu p99 event-loop delay lên tới 428 ms; bộ số liệu hiện có chưa xác định được nguyên nhân.
- **Keep-alive.** Mức 16 cho thông lượng cao nhất trong dải đã đo, 15344–15805 OK/s với p99 1,48–1,69 ms. Khi tăng lên 256, còn 13365–13938 OK/s và p99 tăng lên 21,97–27,41 ms. Cả ba lượt ở mỗi mức đều không có lỗi request. Client và origin đều dùng khoảng một nhân tại các mức này, nên phép đo cùng máy chưa tách được chi phí riêng của từng phía.
- **Kết nối mới.** Ở mức 1, ba lượt đạt 2158–2256 OK/s, p99 0,92–1,17 ms, 0 lỗi và 0 timeout. Sau mỗi lượt quan sát được 15116–15400 dòng TIME_WAIT liên quan tới cổng origin. Lần khởi chạy ban đầu dừng trước cửa sổ đo đầu tiên. Khi chạy lại, client hoàn tất mức 1 rồi thoát ở warm-up mức 16 với mã Windows `0xC0000409` (−1073740791), stderr rỗng. Lượt này không có mẫu latency hay RPS. Chưa xác định được nguyên nhân client thoát hoặc trần kết nối mới của origin.

## Phép đo

Một tiến trình origin và một tiến trình tạo tải dùng chung máy Windows 11 Pro build 26300, AMD Ryzen 7 6800H (8 nhân, 16 luồng), RAM khả dụng cho hệ điều hành 15,26 GiB. Cả hai chạy Node v24.15.0, tsx 4.23.15, TCP IPv4 loopback. Dải cổng động Windows bắt đầu ở 49152, gồm 16384 cổng. Dùng cấu hình hệ điều hành hiện có. Số TCP handle trong JSONL lấy từ Node; Windows không có `ulimit -n`.

Mã đo dựa trên commit `55f5670` và thay đổi 6.1 trong working tree. Bản ghi `environment` chứa SHA-256 của từng file nguồn, harness và lockfile. Mỗi lượt dùng tiến trình origin mới. Cấu hình khác mặc định gồm 12000 kết nối, keep-alive 120 giây và 1 triệu request/kết nối. Backlog yêu cầu 511. Toàn bộ cấu hình thực nằm trong từng bản ghi `ready`. [Dữ liệu thô JSONL](moc-06-1-benchmark.jsonl)

### Chạy lại

Từ gốc repository, cài dependency theo lockfile, chạy tuần tự ba lệnh sau trên máy rảnh. Có thể thêm `--smoke` vào cuối mỗi lệnh để chạy thử với hai kết nối.

```sh
npm ci
node --import tsx tests/bench/client.ts --mode idle > idle.jsonl
node --import tsx tests/bench/client.ts --mode keepalive > keepalive.jsonl
node --import tsx tests/bench/client.ts --mode fresh > fresh.jsonl
```

- **Idle.** Tạo tối đa 200 kết nối/giây, gửi một GET mồi và kiểm tra body trên mỗi kết nối, ổn định 10 giây, giữ 30 giây. Đếm riêng số đã mở TCP, số nhận đúng response và số còn sống ở cuối cửa sổ. Mỗi mức lặp ba lần.
- **Keep-alive và kết nối mới.** GET /, identity, một request đang chờ trên mỗi socket. Warm-up 10 giây, đo 30 giây, ba lần/mức. Thành công đòi hỏi HTTP 200, hết framing, đúng 13 byte `hello world.\n` và thời gian dưới 5 giây. Latency từ lúc phát request tới khi nhận đủ body, bao gồm thời gian kết nối ở mode fresh. Histogram riêng cho từng lượt. Mẫu chọn theo thời điểm bắt đầu request, cho phép request cuối hoàn tất sau cửa sổ. OK/s chỉ tính các request của mẫu đã hoàn tất thành công trong cửa sổ.
- **Tài nguyên.** Lấy mẫu mỗi giây. CPU là tổng thời gian CPU chia cho thời gian thực của các mẫu, 100% tương đương một nhân. RSS là giá trị lấy mẫu cao nhất. Event-loop delay đo tại origin với độ phân giải 10 ms. Bảng ghi giá trị lớn nhất trong các p95/p99 từng giây. TIME_WAIT đếm các dòng bảng TCP có đầu local hoặc remote khớp cổng origin sau lượt đo, có thể gồm kết nối vừa thu hồi.
- **Giới hạn diễn giải.** Hai tiến trình chia sẻ CPU, RAM và TCP stack. Các suite tương thích chạy trong một phần bài idle, lượt discovery trên Windows gặp `EADDRINUSE` khi chạy đồng thời. Số liệu idle vì thế mô tả máy tại lúc đo. Mode HTTP dùng tải kín, client chờ response mới phát request tiếp. Muốn so sánh định lượng với Go/Rust hoặc qua reverse proxy cần đo đối chứng với cùng payload và quy trình.

## Số liệu theo lượt

S/C lần lượt là origin và client. Đơn vị latency là mili giây. Số TCP mới chỉ tính các request bắt đầu trong cửa sổ đo.

### Kết nối idle

| Mức · lần | Mở / GET đúng / sống cuối | Đóng / 503 / timeout | CPU S/C % | RSS S/C MiB | Loop p95/p99 ms | TIME_WAIT |
|---|---|---|---|---|---|---|
| 100 · 1 | 100 / 100 / 100 | 0 / 0 / 0 | 0.5/0.1 | 76.1/76.3 | 23.4/24.1 | 100 |
| 100 · 2 | 100 / 100 / 100 | 0 / 0 / 0 | 0.2/0.1 | 63.4/79.8 | 28.4/29.8 | 100 |
| 100 · 3 | 100 / 100 / 100 | 0 / 0 / 0 | 0.3/0.1 | 63.4/81.4 | 24.4/27.7 | 100 |
| 1000 · 1 | 1000 / 1000 / 1000 | 0 / 0 / 0 | 0.3/0.2 | 74.0/86.6 | 26.1/27.9 | 685 |
| 1000 · 2 | 1000 / 1000 / 1000 | 0 / 0 / 0 | 0.4/0.2 | 73.9/88.4 | 28.0/35.5 | 673 |
| 1000 · 3 | 1000 / 1000 / 1000 | 0 / 0 / 0 | 0.6/0.2 | 74.0/91.3 | 26.9/29.9 | 770 |
| 5000 · 1 | 5000 / 5000 / 5000 | 0 / 0 / 0 | 0.6/0.2 | 112.4/106.1 | 31.4/33.5 | 3230 |
| 5000 · 2 | 5000 / 5000 / 5000 | 0 / 0 / 0 | 0.2/0.1 | 111.2/110.4 | 27.1/29.8 | 2417 |
| 5000 · 3 | 5000 / 5000 / 5000 | 0 / 0 / 0 | 0.8/0.3 | 111.3/119.5 | 29.4/165.2 | 2600 |
| 10000 · 1 | 10000 / 10000 / 10000 | 0 / 0 / 0 | 1.2/0.3 | 162.0/139.4 | 30.2/30.9 | 7659 |
| 10000 · 2 | 10000 / 10000 / 10000 | 0 / 0 / 0 | 0.9/0.3 | 172.1/139.3 | 24.0/427.6 | 7621 |
| 10000 · 3 | 10000 / 10000 / 10000 | 0 / 0 / 0 | 0.6/0.3 | 161.2/141.8 | 22.9/29.3 | 7064 |

Dừng ở mức 10000 theo trần khảo sát idle.

### GET qua keep-alive

| Mức · lần | Thử / OK / lỗi / timeout | OK/s | p50 / p95 / p99 ms | CPU S/C % | RSS S/C MiB | Loop p95/p99 ms | TCP mới / TIME_WAIT |
|---|---|---:|---|---|---|---|---|
| 1 · 1 | 210141 / 210141 / 0 / 0 | 7005 | 0.120 / 0.192 / 0.239 | 61.6/67.6 | 83.7/91.8 | 10.7/11.2 | 0 / 1 |
| 1 · 2 | 214115 / 214115 / 0 / 0 | 7137 | 0.122 / 0.190 / 0.242 | 65.2/65.2 | 83.8/108.6 | 10.1/10.3 | 0 / 1 |
| 1 · 3 | 205404 / 205404 / 0 / 0 | 6847 | 0.125 / 0.192 / 0.240 | 66.9/64.8 | 84.1/111.6 | 10.1/10.6 | 0 / 1 |
| 16 · 1 | 474160 / 474160 / 0 / 0 | 15805 | 0.985 / 1.209 / 1.480 | 101.0/99.8 | 124.5/127.2 | 10.7/11.0 | 0 / 16 |
| 16 · 2 | 470594 / 470594 / 0 / 0 | 15686 | 0.991 / 1.209 / 1.547 | 101.1/99.5 | 123.9/127.6 | 10.7/11.1 | 0 / 16 |
| 16 · 3 | 460323 / 460323 / 0 / 0 | 15344 | 1.000 / 1.299 / 1.693 | 100.5/99.8 | 124.1/173.7 | 10.8/11.4 | 0 / 16 |
| 64 · 1 | 440590 / 440590 / 0 / 0 | 14684 | 4.267 / 5.059 / 5.987 | 100.8/99.4 | 180.1/174.7 | 14.5/15.1 | 0 / 64 |
| 64 · 2 | 453132 / 453132 / 0 / 0 | 15102 | 4.159 / 4.815 / 5.339 | 100.7/100.1 | 180.1/175.0 | 13.7/14.7 | 0 / 64 |
| 64 · 3 | 445501 / 445501 / 0 / 0 | 14848 | 4.227 / 4.871 / 5.399 | 100.3/99.6 | 180.3/174.8 | 14.0/15.7 | 0 / 64 |
| 256 · 1 | 401198 / 401198 / 0 / 0 | 13365 | 18.623 / 23.023 / 27.407 | 100.8/98.5 | 195.4/178.4 | 19.9/20.9 | 0 / 256 |
| 256 · 2 | 418395 / 418395 / 0 / 0 | 13938 | 18.223 / 19.295 / 21.967 | 101.0/99.4 | 198.5/180.2 | 19.1/19.8 | 0 / 256 |
| 256 · 3 | 407787 / 407787 / 0 / 0 | 13584 | 18.463 / 21.295 / 24.687 | 100.6/99.9 | 197.6/179.9 | 19.7/20.6 | 0 / 256 |

Dừng ở mức 256 vì hai lần tăng concurrency liên tiếp có mức tăng RPS không quá 5% trong khi p99 tăng.

### GET với kết nối mới

| Mức · lần | Thử / OK / lỗi / timeout | OK/s | p50 / p95 / p99 ms | CPU S/C % | RSS S/C MiB | Loop p95/p99 ms | TCP mới / TIME_WAIT |
|---|---|---:|---|---|---|---|---|
| 1 · 1 | 64728 / 64728 / 0 / 0 | 2158 | 0.428 / 0.633 / 0.917 | 48.4/84.5 | 132.4/199.2 | 10.5/10.9 | 64728 / 15116 |
| 1 · 2 | 65321 / 65321 / 0 / 0 | 2177 | 0.418 / 0.621 / 1.026 | 46.9/88.5 | 131.3/208.8 | 10.5/11.4 | 65321 / 15400 |
| 1 · 3 | 67670 / 67670 / 0 / 0 | 2256 | 0.403 / 0.577 / 1.172 | 47.8/87.1 | 130.8/209.2 | 10.6/11.3 | 67670 / 15174 |

Dừng ở warm-up mức 16 khi client thoát. Ba lượt ở mức 1 là các cửa sổ đo hoàn chỉnh.
