# Security Map - Bàn giao source và DB

Tài liệu bàn giao giao diện bản đồ an ninh (Camera + Cửa ra vào + Báo động Honeywell IP Alarm II) để team dev clone lại và đọc dữ liệu trực tiếp từ PostgreSQL `network_monitor` bằng tài khoản `otkanban`.

Phần hướng dẫn từng bước cho module báo động (query SQL, tự nhảy tầng, còi kêu liên tục, hiển thị lỗi cảm biến hỏng) xem trong file `HUONG_DAN_BAO_DONG.md`.

## 1. Trong thư mục này có gì

- `frontend/templates/camera_map.html`: file HTML chính của trang bản đồ + block cấu hình `window.CMAPCFG` ở cuối trang.
- `frontend/templates/base.html`: layout khung tham khảo (header, dark mode, biến CSS chung).
- `frontend/i18n/security_map_i18n.json`: danh sách chuỗi giao diện 3 ngôn ngữ (`en`, `vi`, `zh`) trích sẵn từ template, tiện dùng nếu bên dev làm bằng React/Vue/.NET.
- `frontend/static/css/`:
  - `app.css`: biến màu và style chung (Light mode).
  - `dark.css`: biến màu Dark mode (`--gf-panel`, `--gf-border`, ...).
  - `camera_map_doors.css`: style cửa ra vào, Door Drawer, khung vẽ ROI, Lightbox xem ảnh.
  - `camera_map_alarms.css`: style pin báo động, sóng radar đỏ khi báo động, pin cờ lê khi hỏng, hộp thông báo lỗi bảo trì và nút tắt còi.
- `frontend/static/js/`:
  - `theme.js`: bật/tắt Dark mode.
  - `camera_map.js`: bản đồ pan/zoom, pin camera, góc nhìn FOV, bộ lọc Legend, polling `/state`.
  - `camera_map_doors.js`: pin cửa, gắn camera cho cửa, vẽ vùng ROI, xem lịch sử quẹt thẻ và ảnh bằng chứng.
  - `camera_map_alarms.js`: layer báo động realtime, gộp 1 pin với cửa, tự động focus khi có báo động, còi kêu liên tục + nút tắt còi, hộp chẩn đoán lỗi hỏng/bypass.
  - `camera_map_regions.js`: vẽ vùng/khu vực trên bản đồ (tùy chọn, chỉ cần nếu có chức năng sửa vùng).
  - `camera_map_pdf.js`: xuất bản đồ ra PDF.
- `frontend/static/vendor/`: thư viện client (`pdfjs`, `utif`, `jspdf`, `pako.min.js`).
- `backend_reference/routes/` và `backend_reference/services/`: code Flask tham khảo để xem đúng format JSON trả ra và câu query SQL.
- `db/migrations/`: file DDL tạo bảng nếu sau này cần dựng DB riêng.
- `db/grant_otkanban_readonly.sql`: câu lệnh cấp quyền SELECT cho `otkanban` (đã chạy trên DB thật).

## 2. Quyền database cho tài khoản `otkanban`

- Database: `network_monitor` (PostgreSQL)
- Tài khoản: `otkanban` (chỉ có quyền `SELECT`, không ghi/xóa được)

Các bảng đã cấp quyền `SELECT`:

| Nhóm | Tên bảng | Dùng để lấy gì |
|---|---|---|
| Bản đồ & Camera | `camera_map` | Ảnh mặt bằng (`bytea`), kích thước, tòa nhà, `image_rev` |
| | `camera_map_marker` | Tọa độ pin camera (`x, y` từ 0 đến 1), hướng `direction`, `fov`, `view_range` |
| | `camera_map_layer` | Danh sách layer vùng vẽ |
| | `camera_map_region` | Dữ liệu hình học các vùng vẽ (JSONB) |
| | `infra_nvr_camera_status` | Trạng thái online/offline, tên, IP camera theo kênh NVR |
| | `infra_nvr_targets` | Thông tin NVR (`building`, `customs`, `it_only`), không có mật khẩu |
| | `camera_health` | Trạng thái kiểm tra hình ảnh AI (`covered`, `black`, `blurred`...) |
| | `camera_locations` | Camera cắm vào switch/port/phòng máy nào |
| Cửa & Bằng chứng | `security_door` | Pin cửa ra vào (`x, y`, tên cửa, nguồn `winpak`/`ocs`, mã đầu đọc) |
| | `security_door_camera` | Camera gắn với cửa và khung AI `door_region` |
| | `security_evidence` | Ảnh JPEG chụp khi có báo động (`image` bytea, `people_seen`) |
| Báo động IP Alarm | `ip_alarm_panels` | 14 tủ báo động Honeywell (`panel_mac`, `panel_ip`, `online`, `last_seen`, `last_keypad`) |
| | `ip_alarm_zones` | 271 vùng báo động (`map_id, x, y`, `linked_door_id`, `state`, `last_cid`, `last_cid_desc`, `active_since`, `last_event_at`) |
| | `ip_alarm_zone_camera` | Camera gắn trực tiếp vào vùng báo động độc lập + `door_region` |
| | `ip_alarm_events` | Lịch sử sự kiện Contact-ID và lịch sử lỗi/phục hồi cảm biến |

Lưu ý bảo mật:
- Không cấp quyền bảng mật khẩu (`infra_nvr_credentials`, `local_users`, `switch_credentials`).
- Các script đồng bộ tùy chọn trong `door/data/` lấy thông tin kết nối từ biến môi trường qua `door/data/db_config.py`; không đưa mật khẩu vào source code.
- Nếu giao diện của team không hiển thị camera thuộc NVR nội bộ IT thì lọc thêm điều kiện `infra_nvr_targets.it_only = FALSE`.

## 3. Các API frontend đang gọi

Nếu chỉ làm màn hình giám sát (read-only), backend chỉ cần dựng các API GET/POST đọc này:

- `GET /camera_map/maps.json`: danh sách tầng/mặt bằng
- `GET /camera_map/<map_id>/image?v=<rev>`: trả ảnh mặt bằng từ `camera_map.image`
- `GET /camera_map/<map_id>/markers`: danh sách pin camera + trạng thái + camera health
- `GET /camera_map/<map_id>/state`: frontend gọi mỗi 2-3 giây, trả về `image_rev`, `alarm_stamp`, `active_alarms`
- `POST /camera_map/search`: tìm kiếm camera và cửa (`{mode: "locate", q: "..."}`)
- `GET /camera_map/<map_id>/doors`: danh sách cửa trên tầng + camera gắn cửa
- `GET /camera_map/<map_id>/alarms`: danh sách vùng báo động trên tầng + `panel_low_battery` + `active_alarms`
- `GET /camera_map/alarms/catalog`: danh sách tất cả 14 tủ và 271 vùng
- `GET /camera_map/alarms/<zone_id>/events`: lịch sử sự kiện và lỗi của 1 vùng
- `GET /camera_map/alarms/<zone_id>/evidence`: danh sách ảnh bằng chứng của 1 vùng
- `GET /camera_map/evidence/<id>/image`: trả file JPEG từ `security_evidence.image`
- `GET /cameras/thumb/<nvr_ip>/<channel_id>`: ảnh preview camera (tùy chọn)


## 4. Chạy các script đồng bộ dữ liệu tùy chọn

Các script trong `door/data/` không được dùng bởi Node.js read-only viewer. Nếu cần chạy chúng thủ công, cung cấp các biến môi trường từ Secret Vault:

- `DOOR_SOURCE_DB_HOST/PORT/NAME/USER/PASSWORD`
- `DOOR_DEST_DB_HOST/PORT/NAME/USER/PASSWORD`

Không ghi các giá trị bí mật vào file Python hoặc Git. Các script copy dữ liệu có thao tác xóa dữ liệu đích trước khi chèn; chỉ chạy khi đã kiểm tra đúng database đích và có backup.
